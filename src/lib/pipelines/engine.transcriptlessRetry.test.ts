import { cleanupRoleMemoryDispatch, cleanups, fixture, ownedIdleChild } from "./engine.roleMemoryDispatch.fixture";
import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import { ROLE_MEMORY_PREPARATION_MESSAGE } from "@/lib/memory/roleStore";
import { captureProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RuntimeJournal } from "@/runtime-host/journal";
import { defaultPipelinePorts, loadPipelines, patchPipeline, savePipelines, tickPipelines } from "./engine.fixture";

afterEach(cleanupRoleMemoryDispatch);

const UNRECORDED_DELIVERY = "delivery was accepted and the delivery journal holds no record of it";

let launch = 0;

async function exitedProcess(): Promise<ProcessIdentity> {
  const child = await ownedIdleChild();
  const identity = captureProcessIdentity(child.pid);
  child.stdin.end();
  await child.exited;
  return identity;
}

/** A launch whose host started, was stopped with its whole tree confirmed gone,
 * and never wrote its staged transcript. `shape` is how its failure settled. */
async function failedLaunch( engine: "codex" | "claude", shape: "role-memory" | "unrecorded-delivery",
  change: (entry: AgentRegistryEntry) => Partial<AgentRegistryEntry> | Promise<Partial<AgentRegistryEntry>> = () => ({})) {
  const name = `transcriptless-${++launch}`;
  const f = await fixture(name, undefined, engine);
  const launchId = f.launches[0]!, conversationId = f.attempt().conversationId!;
  const staged = f.stage("live");
  const stopped = { ...staged, status: "dead", structuredHost: null, structuredHostOperationId: launchId,
    hostExitProcess: await exitedProcess(), structuredTerminationSurvivors: [] } as unknown as AgentRegistryEntry;
  f.registry.upsert({ ...stopped, ...await change(stopped) });
  f.registry.failSpawn(launchId, shape === "role-memory" ? ROLE_MEMORY_PREPARATION_MESSAGE : UNRECORDED_DELIVERY);
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, `${name}.sqlite`), { structuredHosts: true });
  cleanups.push(() => journal.close());
  let offline = true;
  const client = {
    operationStatus: async (id: string) => {
      if (offline) throw new Error("journal offline");
      return journal.operationResult(id);
    },
    // Retention already removed the events that could prove the message never ran.
    launchDispatchEvidence: async (conversation: string, launch: string, message: string) =>
      ({ ...journal.launchDispatchEvidence(conversation, launch, message), retentionFloorSeq: 1 }),
  } as RuntimeHostClient;
  const ports = defaultPipelinePorts({ spawnRecoveryClient: () => client });
  for (const port of ["failStoppedStageLaunch", "originalLaunchOperations", "conversationDeliveryOutstanding", "conversationHostProcess",
    "conversationHostExited", "conversationRegistered", "stageHostTreeStillRunning", "withRetryRegistryWriter", "firstMessageDelivery",
    "transcriptlessLaunchRefusal"] as const) Object.assign(f.h.ports, { [port]: ports[port] });
  if (shape === "unrecorded-delivery") {
    f.h.ports.firstMessageDelivery = id => id !== launchId ? null : { operationId: `spawn_message_${launchId}`, conversationId,
      state: "failed", kind: "send", evidence: "delivery-record", clientMessageId: null, reason: UNRECORDED_DELIVERY,
      acceptedAt: null, settledAt: null, duplicateRisk: true, resend: null };
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    delete attempt.roleMemoryDispatchWait;
    delete attempt.controllerWait;
    attempt.state = "needs_decision";
    lane.state = "needs_decision";
    lane.stateDetail = attempt.error = UNRECORDED_DELIVERY;
    savePipelines([lane]);
  } else {
    // The first pass opens the settlement wait; its deadline then passes.
    await tickPipelines([], f.h.ports);
    f.h.advanceWallClock(11 * 60_000);
    for (let i = 0; i < 5 && loadPipelines()[0]!.state !== "needs_decision"; i++) {
      await tickPipelines([], f.h.ports);
      f.h.advanceWallClock(1_000);
    }
  }
  // A journal that stays unreadable cannot settle the role-memory wait either.
  offline = shape === "role-memory";
  const lane = loadPipelines()[0]!;
  expect(lane.state, lane.stateDetail ?? "").toBe("needs_decision");
  expect(fs.existsSync(staged.artifactPath)).toBe(false);
  f.h.ports.spawnAgent = f.normalSpawn;
  return { ...f, lane, launchId, artifactPath: staged.artifactPath, retry: () => patchPipeline(lane.id, { action: "retry-stage" }, f.h.ports) };
}

type Failed = Awaited<ReturnType<typeof failedLaunch>>;

async function expectRetained(f: Failed, missing: string) {
  const refused = await f.retry();
  expect(refused.status).toBe(409);
  expect(refused.error).toContain(missing);
  for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
  expect(f.replacements).toHaveLength(0);
  const current = loadPipelines()[0]!;
  expect(current.state).toBe("needs_decision");
  expect(current.runs[0]!.attempts).toHaveLength(1);
  expect(current.runs[0]!.attempts[0]!.launchId).toBe(f.launchId);
}

for (const engine of ["codex", "claude"] as const) for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  test(`retry-stage replaces a stopped ${engine} launch that left no transcript (${shape})`, async () => {
    const f = await failedLaunch(engine, shape);
    expect((await f.retry()).error).toBeUndefined();
    for (let i = 0; i < 3; i++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
    const attempts = loadPipelines()[0]!.runs[0]!.attempts;
    expect(attempts.map(attempt => attempt.state)).toEqual(["failed", "running"]);
    expect(attempts[0]).toMatchObject({ launchId: f.launchId, error: expect.stringContaining(f.launchId) });
    expect(f.replacements).toHaveLength(1);
    expect(attempts[1]!.launchId).toBe(f.replacements[0]!);
    expect(f.registry.spawnReceipt(f.launchId)?.state).toBe("failed");
  });
}

for (const shape of ["role-memory", "unrecorded-delivery"] as const) {
  test.each([
    { name: "a process of its tree still runs", missing: "may still be running", delivered: "is still running",
      change: async () => ({ structuredTerminationSurvivors: [captureProcessIdentity((await ownedIdleChild()).pid)] }) },
    { name: "its process tree was never captured", missing: "whole process tree was never confirmed",
      change: () => ({ structuredTerminationSurvivors: undefined }) },
    { name: "no host exit was recorded", missing: "no exited host process is recorded", delivered: "is not proven stopped",
      change: () => ({ hostExitProcess: undefined }) },
    { name: "its host process still runs", missing: "is not proven exited", delivered: "is still running",
      change: async () => ({ hostExitProcess: captureProcessIdentity((await ownedIdleChild()).pid) }) },
    { name: "a writer still claims its session", missing: "not recorded as stopped", delivered: "unresolved registry writer custody",
      change: () => ({ claimOwner: "structured-host:fixture" }) },
    { name: "another launch owns its registry row", missing: "no longer matches the launch",
      change: () => ({ structuredHostOperationId: "launch-other" }) },
  ])(`retry-stage keeps a launch without a transcript when $name (${shape})`, async ({ change, missing, delivered }) => {
    await expectRetained(await failedLaunch("codex", shape, change), shape === "role-memory" ? missing : delivered ?? missing);
  });

  test(`retry-stage keeps a failed launch whose transcript exists (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    fs.writeFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "fixture" } }) + "\n");
    await expectRetained(f, shape === "role-memory" ? "its staged transcript is not proven absent" : "transcript");
  });

  test(`a transcript that appears while the release commits keeps the original launch (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    const fenced = f.h.ports.withRetryRegistryWriter!;
    f.h.ports.withRetryRegistryWriter = (file, validate, commit) => fenced(file, () => {
      fs.writeFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "fixture" } }) + "\n");
      validate();
    }, commit);
    await expectRetained(f, "changed before the retry committed");
  });

  test(`a pending delivery keeps a launch without a transcript (${shape})`, async () => {
    const f = await failedLaunch("codex", shape);
    f.h.ports.conversationDeliveryOutstanding = () => true;
    await expectRetained(f, "pending delivery");
  });
}
