import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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
import { addStructuredRestartConversation, runtimeJournalClient } from "./startupRecipient.fixture";
import { adoptStructuredHostsAtStartup } from "./startup";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { RuntimeJournal } from "@/runtime-host/journal";
import { PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/store";
import { recoverWorker, reconcileWorkerHosts, WorkerRecoveryHeld } from "./workerCustody";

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
  expect(await resume("resume").catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
  registry = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
  expect(await resume("resume").catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
  await releaseWorker(blocker, "verified-exit");
  const grant = await resume("resume");
  expect(await resume("resume")).toBe(grant);
  expect(await resume("stale").catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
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
  expect(await replace().catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  try {
    registry.upsert({ ...entry, hostExitProcess: { pid: 2147483647, startIdentity: "exited" },
      structuredTerminationSurvivors: [captureProcessIdentity(child.pid)] });
    expect(await replace().catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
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

test("upgrade imports an idle live host once above a lowered limit and preserves its slot", async () => {
  const key = { engine: "codex" as const, sessionId: ["a".repeat(8), "aaaa", "4aaa", "8aaa", "a".repeat(12)].join("-") };
  const { conversation } = addStructuredRestartConversation(registry, directory, { ...key, status: "idle", turn: "idle" });
  const entry = registry.hostEntry(key)!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  const adopt = () => recoverWorker(registry, conversation, registry.hostEntry(key)!, undefined, true);
  const grant = await adopt();
  expect(workerGrant(grant!)).toMatchObject({ origin: "adoption", before: 1, after: 2, limit: 1 });
  registry = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
  await reconcileWorkerHosts(registry);
  expect(await adopt()).toBe(grant);
  await releaseWorker(blocker, "verified-exit");
  expect((await acquireWorker({ project, owner: "another", generation: "two", kind: "local" })).hold?.running).toBe(1);
  expect(activeWorkers().map(row => row.grant_id)).toEqual([grant!]);
});

test.each(["null", "{broken"])("the owed worker import migrates nothing while the legacy archive reads %s", async bytes => {
  const file = path.join(directory, "pipelines-archive.json");
  const state = new Database(path.join(directory, "state.sqlite"));
  const migrated = () => state.query("SELECT collection FROM state_collections WHERE collection IN ('pipelines','pipelines_archive')").all();
  const fenced = () => !!state.query("SELECT 1 FROM worker_cloud_upgrade").get();
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const timers: Array<() => unknown> = [];
  const elapse = async () => { for (const run of timers.splice(0)) await run(); };
  try {
    expect(migrated()).toEqual([]);
    state.exec("INSERT OR IGNORE INTO worker_cloud_upgrade VALUES (1)");
    fs.writeFileSync(file, bytes);
    await adoptStructuredHostsAtStartup({ registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
      refreshTranscriptState: async () => {}, resolveCodexOwner: () => null, resolveClaudeOwner: () => null,
      adoptClaude: async () => [], schedule: callback => { timers.push(callback); return { unref() {} }; } });
    for (let round = 0; round < 3; round++) await elapse();
    expect(migrated()).toEqual([]);
    expect(fenced()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(bytes);
    // The import is still owed, so a repaired archive admits workers again.
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [] }));
    await elapse();
    expect(fenced()).toBe(false);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    state.close();
  }
});

test.each([false, true])("migration waits or continues its admitted source at capacity (source admitted %s)", async admitted => {
  const source = path.join(directory, "source.jsonl");
  const at = "2026-07-10T12:00:00.000Z";
  registry.reconcileConversations([{ engine: "codex", path: source, accountId: "source",
    launchProfile: emptyLaunchProfile({ cwd: directory, project, role: "worker", title: "Check migration admission" }),
    observedAt: at, turn: { state: "idle", source: "empty", terminalAt: null } }]);
  const conversation = registry.conversationForPath(source)!;
  if (admitted) await releaseWorker(blocker, "verified-exit");
  const original = admitted ? await recoverWorker(registry, conversation, null, "source-launch") : null;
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
  if (admitted) {
    await advance();
    expect(creates).toHaveLength(1);
    expect(verifies).toBeGreaterThan(0);
    expect(activeWorkers().map(row => row.grant_id)).toEqual([original!]);
    const committed = registry.conversation(conversation.id)!;
    expect(committed.migration?.phase).toBe("committed");
    expect(await recoverWorker(registry, committed, null, "another").catch(error => error)).toBeInstanceOf(WorkerRecoveryHeld);
    const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
      stdin: "pipe", stdout: "ignore", stderr: "ignore",
    });
    try {
      for (const generation of committed.generations) {
        registry.upsert({ key: { engine: committed.engine, sessionId: generation.id }, artifactPath: generation.path,
          cwd: directory, accountId: generation.accountId, launchProfile: generation.launchProfile,
          structuredHostOperationId: generation.path === source ? "source-launch" : creates[0],
          status: "dead", host: null, structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null,
          hostExitProcess: { pid: 2147483647, startIdentity: "exited" },
          structuredTerminationSurvivors: generation.path === source ? [captureProcessIdentity(child.pid)] : [] });
      }
      await reconcileWorkerHosts(registry);
      expect(activeWorkers().map(row => row.grant_id)).toEqual([original!]);
    } finally {
      child.stdin.end();
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
    await reconcileWorkerHosts(registry);
    expect(activeWorkers()).toHaveLength(0);
    expect(await releaseWorker(original!, "verified-exit")).toBeFalse();
    return;
  }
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

const reopen = () => new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
const nextLane = () => acquireWorker({ project, owner: "lane:next", kind: "local", generation: "next" });

for (const engine of ["codex", "claude"] as const) {
  for (const boundary of ["reserve", "refusal", "exec", "survivor"]) {
    test(`${engine} receiptless boot reconciles only proven non-start after ${boundary}`, async () => {
      const key = { engine, sessionId: ["a".repeat(8), "aaaa", "4aaa", "8aaa", "a".repeat(12)].join("-") };
      const { conversation } = addStructuredRestartConversation(registry, directory,
        { ...key, status: "unhosted", turn: "idle" });
      registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "previous",
        role: "builder", stageId: "build", stageOrder: 0, round: 1, slot: "build:1", parentConversationId: null });
      await releaseWorker(blocker, "verified-exit");
      const reserved = await recoverWorker(registry, conversation, registry.hostEntry(key), undefined, false, "reserve");
      expect((await nextLane()).hold?.running).toBe(1);
      if (boundary !== "reserve") {
        const { beforeStructuredSetupExec } = await import("./structuredSetupCustody");
        const adopt = engine === "codex" ? adoptCodexRegistryHosts : adoptClaudeRegistryHosts;
        let calls = 0;
        await adopt(registry, () => ({} as never), { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
          () => true, undefined, {
            admit: () => null, onFailure: () => {},
            adoptHost: async () => {
              calls++;
              if (boundary === "exec") beforeStructuredSetupExec();
              throw new Error("adoption interrupted");
            },
          });
        expect(calls).toBe(1);
        const entry = registry.hostEntry(key)!;
        expect(entry.claimOwner).toBeNull();
        if (boundary === "survivor") registry.upsert({ ...entry, structuredTerminationSurvivors: [captureProcessIdentity(process.pid)] });
      }
      for (let pass = 0; pass < 3; pass++) await reconcileWorkerHosts(reopen());
      if (boundary === "exec" || boundary === "survivor") {
        expect((await nextLane()).hold?.running).toBe(1);
        expect(activeWorkers()[0]?.grant_id).toBe(reserved!);
      } else {
        expect((await nextLane()).grant?.before).toBe(0);
        expect(await releaseWorker(reserved!, "verified-exit")).toBeFalse();
      }
    });
  }
}

for (const outcome of ["refusal", "rollback during creation", "borrowed", "unknown", "cleanup", "cleanup pending"]) {
  test(`migration rollback across restart protects the exact worker after ${outcome}`, async () => {
    const { CodexForkOutcomeUnknownError } = await import("@/lib/accounts/migration/provider");
    const source = path.join(directory, "source.jsonl");
    const at = "2026-07-10T12:00:00.000Z";
    registry.reconcileConversations([{ engine: "codex", path: source, accountId: "source",
      launchProfile: emptyLaunchProfile({ cwd: directory, project, role: "worker", title: "Switch worker" }),
      observedAt: at, turn: { state: "idle", source: "empty", terminalAt: null } }]);
    const conversation = registry.conversationForPath(source)!;
    await releaseWorker(blocker, "verified-exit");
    if (outcome === "borrowed") await recoverWorker(registry, conversation, null, "source-launch");
    registry.requestConversationReseat(conversation.id, "destination");
    let grant = "";
    const failed = await advanceConversationMigration(conversation.id, registry, {
      virtualSource: true,
      async create(input) {
        grant = activeWorkers()[0]!.grant_id;
        if (outcome === "rollback during creation") registry.rollbackConversationMigration(conversation.id);
        if (outcome === "unknown") throw new CodexForkOutcomeUnknownError();
        if (!outcome.startsWith("cleanup")) throw new Error("refused before host setup");
        return { operationId: input.operationId, nativeId: "successor", path: path.join(directory, "successor.jsonl"),
          historyHash: "sample", continuityPaths: [], host: { kind: "codex-app-server", identity: "successor", epoch: 1, verifiedAt: at } };
      },
      async verify() { throw new Error("verification refused"); },
      async cleanup() { if (outcome === "cleanup pending") throw new Error("unconfirmed cleanup"); },
    });
    expect(failed.migration?.phase).toBe(outcome === "rollback during creation" ? "rolled-back" : "failed-recoverable");
    expect(grant).toBeTruthy();
    if (outcome !== "rollback during creation") expect(registry.rollbackConversationMigration(conversation.id).migration?.phase).toBe("rolled-back");
    for (let pass = 0; pass < 3; pass++) await reconcileWorkerHosts(reopen());
    if (outcome === "refusal" || outcome === "rollback during creation" || outcome === "cleanup") {
      expect(reopen().conversation(conversation.id)?.migration?.retiredWorkerGrant).toBe(grant);
      expect((await nextLane()).grant?.before).toBe(0);
      expect(await releaseWorker(grant, "verified-exit")).toBeFalse();
    } else {
      expect((await nextLane()).hold?.running).toBe(1);
      expect(activeWorkers()[0]?.grant_id).toBe(grant);
    }
  });
}
