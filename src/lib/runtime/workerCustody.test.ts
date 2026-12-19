import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AgentRegistry } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { advanceConversationMigration } from "@/lib/accounts/migration/coordinator";
import { acquireWorker, activeWorkers, releaseWorker, workerGrant } from "@/lib/state/workerSlots";
import { setProjectWorkerLimit } from "@/lib/operator/workerLimit";
import { projectForCwd } from "@/lib/scanner/describe";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { adoptClaudeRegistryHosts, adoptCodexRegistryHosts } from "./registry";
import { addStructuredRestartConversation } from "./startupRecipient.fixture";
import { recoverWorker, WorkerRecoveryHeld } from "./workerCustody";

const original = process.env.LLV_STATE_DIR;
let directory: string;
let registry: AgentRegistry;
let project: string;
let blocker: string;
beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "worker-custody-"));
  process.env.LLV_STATE_DIR = directory;
  registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  project = projectForCwd(directory)!;
  setProjectWorkerLimit(project, 1, { kind: "operator", via: "test" }, null);
  const decision = await acquireWorker({ project, owner: "fixture", generation: "one", kind: "local", dispatch: true });
  blocker = decision.grant!.id;
});
afterEach(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = original;
  fs.rmSync(directory, { force: true, recursive: true });
});

for (const engine of ["codex", "claude"] as const) {
  test(`${engine} receiptless boot waits before the claim and admits one native adoption after release`, async () => {
    const sessionId = randomUUID();
    const { conversation } = addStructuredRestartConversation(registry, directory,
      { engine, sessionId, status: "unhosted", turn: "idle" });
    registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "previous",
      role: "builder", stageId: "build", stageOrder: 0, round: 1, slot: "build:1", parentConversationId: null });
    let calls = 0;
    let holds = 0;
    let recorded: string | undefined;
    const run = async (lowerDuringSetup = false) => {
      const adopt = engine === "codex" ? adoptCodexRegistryHosts : adoptClaudeRegistryHosts;
      await adopt(registry, () => {
        if (lowerDuringSetup) setProjectWorkerLimit(project, 1, { kind: "operator", via: "test" }, null);
        return {} as never;
      }, { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
        () => true, undefined, {
          workerHeld: () => { holds++; }, admit: () => null,
          adoptHost: async () => {
            calls++;
            recorded = activeWorkers().find(row => row.conversation === conversation.id)?.grant_id;
            throw new Error("end of simulated native start");
          },
          onFailure: () => {},
        });
    };
    await run();
    await run();
    expect(holds).toBe(2);
    expect(calls).toBe(0);
    const key = { engine, sessionId };
    expect(registry.hostEntry(key)?.claimEpoch).toBe(3);
    setProjectWorkerLimit(project, 2, { kind: "operator", via: "test" }, null);
    await run(true);
    expect(holds).toBe(3);
    expect(calls).toBe(0);
    expect(registry.hostEntry(key)?.claimOwner).toBeNull();
    expect(registry.hostEntry(key)?.structuredHost?.protocolVersion).toBe("test");
    expect(activeWorkers()).toHaveLength(1);
    await releaseWorker(blocker, "verified-exit");
    await run();
    expect(calls).toBe(1);
    expect(workerGrant(recorded!)).toMatchObject({ helpers: 1, before: 0, after: 1, limit: 1 });
    expect(registry.hostEntry(key)?.structuredHost?.protocolVersion).toBe("test");
  });
}

test("rehost holds across a registry reopen and fences another generation", async () => {
  const { conversation } = addStructuredRestartConversation(registry, directory,
    { sessionId: randomUUID(), status: "dead", turn: "idle" });
  const resume = (operation: string) => recoverWorker(registry, registry.conversation(conversation.id), null, operation);
  await expect(resume("resume")).rejects.toBeInstanceOf(WorkerRecoveryHeld);
  registry = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
  await expect(resume("resume")).rejects.toBeInstanceOf(WorkerRecoveryHeld);
  await releaseWorker(blocker, "verified-exit");
  const grant = await resume("resume");
  expect(await resume("resume")).toBe(grant);
  await expect(resume("stale")).rejects.toBeInstanceOf(WorkerRecoveryHeld);
  expect(activeWorkers()).toHaveLength(1);
  expect(workerGrant(grant!)).toMatchObject({ before: 0, after: 1, origin: "recovery" });
});

test("replacement needs positive exit evidence for the bound launch, including surviving children", async () => {
  const key = { engine: "codex" as const, sessionId: randomUUID() };
  const { conversation } = addStructuredRestartConversation(registry, directory, { ...key, status: "dead", turn: "idle" });
  await releaseWorker(blocker, "verified-exit");
  const launch = "prior";
  const original = await recoverWorker(registry, conversation, null, launch);
  const entry = { ...registry.hostEntry(key)!, structuredHostOperationId: launch };
  registry.upsert(entry);
  const replace = () => recoverWorker(registry, conversation, registry.hostEntry(key)!, sessionKeyId(key), false, "reserve");
  await expect(replace()).rejects.toBeInstanceOf(WorkerRecoveryHeld);
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  try {
    registry.upsert({ ...entry, hostExitProcess: { pid: 2147483647, startIdentity: "exited" },
      structuredTerminationSurvivors: [captureProcessIdentity(child.pid)] });
    await expect(replace()).rejects.toBeInstanceOf(WorkerRecoveryHeld);
    expect(activeWorkers()[0]?.grant_id).toBe(original!);
  } finally {
    child.stdin.end();
    await child.exited;
  }
  expect(child.exitCode).toBe(0);
  const admitted = await replace();
  expect(admitted).not.toBe(original);
  expect(activeWorkers().map(row => row.grant_id)).toEqual([admitted!]);
  expect(await releaseWorker(original!, "verified-exit")).toBe(false);
  expect(workerGrant(admitted!)).toMatchObject({ before: 0, after: 1 });
});

test("migration waits before provider creation and reuses the admitted operation at verification", async () => {
  const source = path.join(directory, "source.jsonl");
  const at = "2026-07-10T12:00:00.000Z";
  registry.reconcileConversations([{ engine: "codex", path: source, accountId: "source",
    launchProfile: emptyLaunchProfile({ cwd: directory, project, role: "worker", title: "Check migration admission" }),
    observedAt: at, turn: { state: "idle", source: "empty", terminalAt: null } }]);
  const conversation = registry.conversationForPath(source)!;
  registry.requestConversationReseat(conversation.id, "destination");
  const creates: string[] = [];
  let verifies = 0;
  const advance = (authorizeTarget?: () => void) => advanceConversationMigration(conversation.id, registry, {
    virtualSource: true,
    async create(input) {
      creates.push(input.operationId);
      return { operationId: input.operationId, nativeId: "successor", path: path.join(directory, "successor.jsonl"),
        historyHash: "sample", continuityPaths: [],
        host: { kind: "codex-app-server", identity: "successor", epoch: 1, verifiedAt: at } };
    },
    async verify() { verifies++; },
  }, { authorizeTarget });
  await advance();
  await advance();
  setProjectWorkerLimit(project, 2, { kind: "operator", via: "test" }, null);
  let authorized = false;
  await advance(() => {
    authorized = true;
    setProjectWorkerLimit(project, 1, { kind: "operator", via: "test" }, null);
  });
  expect(authorized).toBe(true);
  expect(activeWorkers().map(row => row.grant_id)).toEqual([blocker]);
  expect(creates).toHaveLength(0);
  expect(verifies).toBe(0);
  await releaseWorker(blocker, "verified-exit");
  await advance();
  expect(creates).toHaveLength(1);
  expect(verifies).toBeGreaterThan(0);
  const row = activeWorkers()[0]!;
  expect(row.binding).toBe(creates[0]!);
  expect(workerGrant(row.grant_id)).toMatchObject({ project, helpers: 1, after: 1 });
});
