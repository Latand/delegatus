import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, spyOn, test } from "bun:test";

import { emptyLaunchProfile, type SuccessorProviderPort } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { linkedPeer } from "@/lib/links/linked";
import { updateRemoteProjects } from "@/lib/links/boardLinks";
import { atomicWrite, setShared, writePeers, type Link } from "@/lib/links/state";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { recordProjectRemote } from "@/lib/projects/aliases";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { RoleMemoryChanged } from "@/lib/memory/privacy";
import { roleMemoryCollection, roleMemoryRevisionToken } from "@/lib/memory/roleStore";
import { blockingWaitDiagnostics, resetBlockingWaitsForTests } from "@/lib/blockingWaits";
import type { RuntimeHostClient } from "./client";
import { advanceConversationMigration, drainHeldDeliveries } from "@/lib/accounts/migration/manualSwitch";
import { whileRegistryWriterHeld, registryLockHolder, sqliteRegistryFixture } from "@/lib/agent/registryLockHolderFixture";
import { DeliveryProgressStore } from "./deliveryProgress";
import { runtimeImageCapability } from "./runtimeImageStore";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "./structuredMessageDelivery";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-message-sqlite-"));

afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

for (const syncing of [false, true]) {
  for (const reseating of [false, true]) {
    for (const refusal of ["project_not_linked", "link_revoked"] as const) {
      test(`linked admission refuses ${reseating ? "a new account reseat" : "a reservation"} after the registry writer wait (${syncing ? "synchronizing" : "live"}, ${refusal})`, async () => {
        const fixture = sqliteRegistryFixture("llv-link-admission-wait");
        const { registry, sqliteFilename } = fixture;
        const artifactPath = "/sessions/link-admission.jsonl";
        const conversation = registry.ensureConversation("codex", artifactPath, "default");
        const generation = conversation.generations.at(-1)!;
        registry.upsert({
          key: { engine: "codex", sessionId: generation.id }, artifactPath,
          cwd: generation.launchProfile.cwd, accountId: generation.accountId, status: "idle", host: null,
          structuredHost: { kind: "codex-app-server", endpoint: "stdio:link-fixture",
            process: { pid: 101, startIdentity: "link-fixture" }, eventCursor: 1, protocolVersion: "v2",
            writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
          claimEpoch: 1, claimOwner: "structured-host:link-fixture", pendingAction: null,
        });
        if (reseating) registry.setEngineRouting("codex", "seat-active");
        const before = registry.snapshot();
        expect(conversation.migration).toBeNull();
        const holder = registryLockHolder(sqliteFilename);
        let authorized = true;
        let commands = 0;
        let guardReads = 0;
        let successorCreates = 0;
        let migrationTicks = 0;
        const provider: SuccessorProviderPort = {
          virtualSource: true,
          async create(input) {
            successorCreates++;
            return {
              operationId: input.operationId, nativeId: "link-successor",
              path: "/sessions/link-successor.jsonl", continuityPaths: [], historyHash: "fixture-history",
              host: { kind: "codex-app-server", identity: "link-successor", epoch: 1,
                verifiedAt: "2026-10-09T00:00:00.000Z" },
            };
          },
          async verify() {},
        };
        const client = {
          readSession: async () => ({ conversationId: conversation.id, artifactPath,
            sessionKey: { engine: "codex", sessionId: generation.id },
            hostKind: "codex-app-server", host: "hosted", turn: "busy",
            capabilities: { steer: true, structuredAttention: true } }),
          command: async () => { commands++; throw new Error("revoked message reached the host"); },
        } as unknown as RuntimeHostClient;
        try {
          await holder.hold(5_000);
          const sending = enqueueStructuredMessage({
            path: artifactPath, conversationId: conversation.id, policy: "queue",
            text: "Linked words awaiting authorization.", clientMessageId: "linked-writer-wait",
            admissionGuard: () => {
              guardReads++;
              if (!authorized) throw new DeliveryAdmissionRefusedError(refusal);
            },
          }, { enabled: () => true, client: () => syncing ? null : client, registry: () => registry,
            kick: () => {}, requestMigrationTick: () => { migrationTicks++; }, startupFailed: () => false, progress: null });
          // The preliminary check has passed, while the other process owns the writer.
          for (let tries = 0; tries < 100 && guardReads === 0; tries++) await Bun.sleep(5);
          expect(guardReads).toBeGreaterThan(0);
          await Bun.sleep(30);
          authorized = false;
          await holder.release();
          expect(await sending).toMatchObject({ ok: false, status: 409, error: refusal });
          expect(Object.values(registry.snapshot().heldDeliveries)).toHaveLength(0);
          expect(Object.values(registry.snapshot().deliveryOperationOwners)).toHaveLength(0);
          // A requested migration can run independently of the refused reservation.
          if (registry.conversation(conversation.id)!.migration) {
            await advanceConversationMigration(conversation.id, registry, provider);
          }
          const after = registry.snapshot();
          expect(successorCreates).toBe(0);
          expect(after.migrationIntents).toEqual(before.migrationIntents);
          expect(registry.conversation(conversation.id)!.migration).toBeNull();
          expect(registry.conversation(conversation.id)!.generations).toEqual(conversation.generations);
          expect(after.engineRouting).toEqual(before.engineRouting);
          expect(migrationTicks).toBe(0);
          expect(commands).toBe(0);
        } finally {
          await holder.close(); registry.close(); fixture.cleanup();
        }
      });
    }
  }
}


for (const syncing of [false, true]) {
  for (const admitted of [false, true]) {
    for (const refusal of ["project_not_linked", "link_revoked"] as const) {
      test(`linked send ${admitted ? "keeps an admitted operation on its source account" : "leaves no migration when reservation admission refuses"} (${syncing ? "synchronizing" : "live"}, ${refusal})`, async () => {
        const fixture = sqliteRegistryFixture("llv-link-reservation-wait");
        const { registry, sqliteFilename, root } = fixture;
        const previousState = process.env.LLV_STATE_DIR;
        process.env.LLV_STATE_DIR = path.join(root, "link-state");
        const holder = registryLockHolder(sqliteFilename);
        const artifactPath = "/sessions/link-reservation.jsonl";
        const conversation = registry.ensureConversation("codex", artifactPath, "default");
        const generation = conversation.generations.at(-1)!;
        const project = projectIdentityFromRemote("https://code.example.test/acme/reservation", root)!;
        const peer: Link = { id: "fixture-peer", install: crypto.randomUUID(), label: "Other", grantId: crypto.randomUUID(),
          token: "fixture", state: "active", lastCall: null, error: null, url: "http://127.0.0.1:1", store: crypto.randomUUID() };
        recordProjectRemote(project);
        setShared({ v: 1, all: false, projects: [project.project] });
        atomicWrite(path.join(process.env.LLV_STATE_DIR, "links/self.json"), { v: 1, installId: crypto.randomUUID() });
        writePeers({ v: 1, peers: [peer] });
        updateRemoteProjects(peer.id, [{ key: project.project, name: "reservation" }], peer.store);
        const guard = () => {
          const live = linkedPeer("peer", peer.id);
          if (!live) throw new DeliveryAdmissionRefusedError("link_revoked");
          if (!live.projects.has(project.project)) throw new DeliveryAdmissionRefusedError("project_not_linked");
        };
        guard();
        registry.upsert({ key: { engine: "codex", sessionId: generation.id }, artifactPath,
          cwd: generation.launchProfile.cwd, accountId: generation.accountId, status: "idle", host: null,
          structuredHost: { kind: "codex-app-server", endpoint: "stdio:link-fixture",
            process: { pid: 101, startIdentity: "link-fixture" }, eventCursor: 1, protocolVersion: "v2",
            writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
          claimEpoch: 1, claimOwner: "structured-host:link-fixture", pendingAction: null });
        registry.setEngineRouting("codex", "seat-active");
        const original = admitted ? registry.holdDelivery(conversation.id,
          "Words waiting for a durable reservation.", "linked-reservation-wait", "text", [], null, { policy: "queue" }) : null;
        const before = registry.snapshot();
        let commands = 0;
        let successorCreates = 0;
        let ticks = 0;
        let waiting = false;
        let guardDuringWait = false;
        const originalHold = registry.holdDeliveryOffLoop.bind(registry);
        const hold = spyOn(registry, "holdDeliveryOffLoop").mockImplementation(async (...args) => {
          if (!waiting) {
            await holder.hold(5_000);
            waiting = true;
          }
          return originalHold(...args);
        });
        const provider: SuccessorProviderPort = { virtualSource: true,
          async create(input) { successorCreates++; return { operationId: input.operationId, nativeId: "link-successor",
            path: "/sessions/link-successor.jsonl", continuityPaths: [], historyHash: "fixture-history",
            host: { kind: "codex-app-server", identity: "link-successor", epoch: 1, verifiedAt: "2026-10-09T00:00:00.000Z" } }; },
          async verify() {} };
        const client = { readSession: async () => ({ conversationId: conversation.id, artifactPath,
          sessionKey: { engine: "codex", sessionId: generation.id }, hostKind: "codex-app-server", host: "hosted", turn: "busy",
          capabilities: { steer: true, structuredAttention: true } }),
          command: async (command: { operationId: string; idempotencyKey: string; conversationId: string }) => {
            commands++;
            if (!admitted) throw new Error("refused message reached the host");
            return { operationId: command.operationId, replayed: false, receipt: { operationId: command.operationId,
              idempotencyKey: command.idempotencyKey, conversationId: command.conversationId, kind: "send" as const,
              status: "delivered" as const, at: "2026-10-09T00:00:00.000Z", revision: 1 } };
          } } as unknown as RuntimeHostClient;
        try {
          const sending = enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, policy: "queue",
            text: "Words waiting for a durable reservation.", clientMessageId: "linked-reservation-wait",
            admissionGuard: () => { if (waiting) guardDuringWait = true; guard(); } },
          { enabled: () => true, client: () => syncing ? null : client, registry: () => registry,
            kick: () => {}, requestMigrationTick: () => { ticks++; }, startupFailed: () => false, progress: null });
          for (let tries = 0; tries < 200 && !waiting; tries++) await Bun.sleep(5);
          expect(waiting).toBe(true);
          if (refusal === "project_not_linked") setShared({ v: 1, all: false, projects: [] });
          else writePeers({ v: 1, peers: [{ ...peer, state: "revoked" }] });
          await holder.release();
          const result = await sending;
          if (original) {
            /* Routing elsewhere starts no switch: the operation admitted before
               the revocation finishes on the account it was admitted on. */
            expect(result).toMatchObject({ ok: true, outcome: syncing ? "held" : "delivered", operationId: original.command.operationId });
            expect(registry.conversation(conversation.id)!.migration).toBeNull();
            const delivered: string[] = [];
            const delivery = { async deliver(input: { delivery: { command: { operationId: string } }; path: string }) {
              expect(input.path).toBe(artifactPath);
              delivered.push(input.delivery.command.operationId);
              return "delivered" as const;
            } };
            await drainHeldDeliveries(conversation.id, delivery, registry);
            await drainHeldDeliveries(conversation.id, delivery, registry);
            expect({ commands, delivered }).toEqual(syncing
              ? { commands: 0, delivered: [original.command.operationId] }
              : { commands: 1, delivered: [] });
            expect(successorCreates).toBe(0);
            expect(registry.conversation(conversation.id)!.migration).toBeNull();
            expect(registry.conversation(conversation.id)!.generations).toEqual(conversation.generations);
            expect(registry.snapshot().engineRouting.codex.activeAccountId).toBe(before.engineRouting.codex.activeAccountId);
            return;
          }
          expect(result).toMatchObject({ ok: false, status: 409, error: refusal, admission: "refused" });
          expect(guardDuringWait).toBe(true);
          if (registry.conversation(conversation.id)!.migration) await advanceConversationMigration(conversation.id, registry, provider);
          const after = registry.snapshot();
          expect(successorCreates).toBe(0);
          expect(after.migrationIntents).toEqual(before.migrationIntents);
          expect(registry.conversation(conversation.id)!.migration).toBeNull();
          expect(registry.conversation(conversation.id)!.generations).toEqual(conversation.generations);
          expect(after.heldDeliveries).toEqual(before.heldDeliveries);
          expect(after.deliveryOperationOwners).toEqual(before.deliveryOperationOwners);
          expect(after.engineRouting).toEqual(before.engineRouting);
          expect(commands).toBe(0);
          expect(ticks).toBe(0);
        } finally {
          hold.mockRestore(); await holder.close(); registry.close();
          if (previousState === undefined) delete process.env.LLV_STATE_DIR;
          else process.env.LLV_STATE_DIR = previousState;
          fixture.cleanup();
        }
      });
    }
  }
}


for (const syncing of [false, true]) {
  test(`a full reservation queue refuses a routed-elsewhere send without starting a switch (${syncing ? "synchronizing" : "live"})`, async () => {
    const fixture = sqliteRegistryFixture("llv-link-full-reservation");
    const { registry } = fixture;
    const artifactPath = "/sessions/full-reservation.jsonl";
    try {
      const conversation = registry.ensureConversation("codex", artifactPath, "default");
      const generation = conversation.generations.at(-1)!;
      for (let n = 0; n < 100; n++) registry.holdDelivery(conversation.id, "Admitted words.", `admitted-${n}`);
      /* A published owner admits a synchronizing send as far as the reservation limit. */
      if (syncing) registry.upsert({ key: { engine: "codex", sessionId: generation.id }, artifactPath,
        cwd: generation.launchProfile.cwd, accountId: generation.accountId, status: "idle", host: null,
        structuredHost: { kind: "codex-app-server", endpoint: "stdio:full-reservation",
          process: { pid: 101, startIdentity: "full-reservation" }, eventCursor: 1, protocolVersion: "v2",
          writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 1, claimOwner: "structured-host:full-reservation", pendingAction: null });
      registry.setEngineRouting("codex", "seat-active");
      const before = registry.snapshot();
      const client = { readSession: async () => ({ conversationId: conversation.id, artifactPath,
        sessionKey: { engine: "codex", sessionId: generation.id }, hostKind: "codex-app-server", host: "hosted", turn: "busy",
        capabilities: { steer: true, structuredAttention: true } }),
        command: async () => { throw new Error("full queue reached the host"); } } as unknown as RuntimeHostClient;
      const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
        text: "Words exceeding the queue limit.", clientMessageId: "full-reservation", admissionGuard: () => {} },
      { enabled: () => true, client: () => syncing ? null : client, registry: () => registry,
        kick: () => {}, requestMigrationTick: () => {}, startupFailed: () => false, progress: null });
      expect(result).toMatchObject({ ok: false, error: "held delivery limit reached for conversation" });
      expect(registry.snapshot()).toEqual(before);
    } finally {
      registry.close(); fixture.cleanup();
    }
    /* The send answers in well under a second; filling the queue with 100
       SQLite reservations takes several seconds on a loaded two-CPU runner. */
  }, 30_000);
}


for (const syncing of [false, true]) {
  test(`an admitted linked operation keeps its terminal recovery after revocation (${syncing ? "synchronizing" : "live"})`, async () => {
    const fixture = sqliteRegistryFixture("llv-link-admitted-recovery");
    const { registry } = fixture;
    const artifactPath = "/sessions/link-recovery.jsonl";
    try {
      const conversation = registry.ensureConversation("codex", artifactPath, "default");
      const generation = conversation.generations.at(-1)!;
      const original = registry.holdDelivery(conversation.id, "Already admitted words.", "link-recovery");
      registry.recordDeliveryOutcome(original.id, "delivered", null, "delivered");
      /* A published owner admits a synchronizing send to its terminal replay;
         routing elsewhere neither starts a switch nor bypasses that owner. */
      if (syncing) registry.upsert({ key: { engine: "codex", sessionId: generation.id }, artifactPath,
        cwd: generation.launchProfile.cwd, accountId: generation.accountId, status: "idle", host: null,
        structuredHost: { kind: "codex-app-server", endpoint: "stdio:link-recovery",
          process: { pid: 101, startIdentity: "link-recovery" }, eventCursor: 1, protocolVersion: "v2",
          writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 1, claimOwner: "structured-host:link-recovery", pendingAction: null });
      registry.setEngineRouting("codex", "seat-active");
      const before = registry.snapshot();
      let guardReads = 0;
      let commands = 0;
      const client = {
        readSession: async () => ({ conversationId: conversation.id, artifactPath,
          sessionKey: { engine: "codex", sessionId: generation.id },
          hostKind: "codex-app-server", host: "hosted", turn: "idle",
          capabilities: { steer: true, structuredAttention: true } }),
        command: async () => { commands++; throw new Error("terminal replay reached the host"); },
      } as unknown as RuntimeHostClient;
      const result = await enqueueStructuredMessage({
        path: artifactPath, conversationId: conversation.id,
        text: original.text, clientMessageId: original.clientMessageId!,
        admissionGuard: () => { guardReads++; throw new DeliveryAdmissionRefusedError("link_revoked"); },
      }, { enabled: () => true, client: () => syncing ? null : client, registry: () => registry,
        kick: () => {}, requestMigrationTick: () => {}, startupFailed: () => false, progress: null });
      expect(result).toMatchObject({ ok: true, outcome: "delivered", operationId: original.command.operationId });
      expect(guardReads).toBe(0);
      expect(commands).toBe(0);
      const after = registry.snapshot();
      expect(after.heldDeliveries).toEqual(before.heldDeliveries);
      expect(after.deliveryOperationOwners).toEqual(before.deliveryOperationOwners);
      expect(after.migrationIntents).toEqual(before.migrationIntents);
      expect(registry.conversation(conversation.id)!.migration).toBeNull();
      expect(registry.conversation(conversation.id)!.generations).toEqual(conversation.generations);
    } finally {
      registry.close(); fixture.cleanup();
    }
  });
}

test("exact-key replay after SQLite compaction and reopen never publishes another command", async () => {
  const filename = path.join(sandbox, "compacted-replay.json");
  const artifactPath = "/sessions/compacted-replay.jsonl";
  let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const conversation = registry.ensureConversation("codex", artifactPath, "default");
    const generation = conversation.generations.at(-1)!;
    const original = registry.holdDelivery(conversation.id, "unknown-fate message", "compacted-replay");
    registry.recordDeliveryOutcome(original.id, "failed", "unconfirmed result", "unverified");
    const owner = registry.snapshot().deliveryOperationOwners[original.command.operationId]!;
    registry.compactDeliveryReservations();
    registry.close();
    registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    const before = registry.snapshot().heldDeliveries;
    let commands = 0;
    const client = {
      readSession: async () => ({ conversationId: conversation.id, artifactPath,
        sessionKey: { engine: "codex", sessionId: generation.id },
        hostKind: "codex-app-server", host: "hosted", turn: "idle",
        capabilities: { steer: true, structuredAttention: true } }),
      command: async () => { commands++; throw new Error("unexpected engine command"); },
    } as unknown as RuntimeHostClient;
    const assignment = spyOn(registry, "beginDeliveryAttempt");
    try {
      const result = await enqueueStructuredMessage({
        path: artifactPath, conversationId: conversation.id,
        text: original.text, clientMessageId: original.clientMessageId!,
      }, { enabled: () => true, client: () => client, registry: () => registry, kick: () => {} });
      expect(result).toMatchObject({ ok: false, outcome: "failed", status: 409, error: "unconfirmed result" });
      expect(commands).toBe(0);
      expect(assignment).not.toHaveBeenCalled();
      expect(registry.snapshot().heldDeliveries).toEqual(before);
      expect(registry.snapshot().deliveryOperationOwners[original.command.operationId]).toEqual(owner);
    } finally {
      assignment.mockRestore();
    }
  } finally {
    registry.close();
  }
});

test("synchronization owner lookup reuses the SQLite read-only snapshot", async () => {
  const filename = path.join(sandbox, "agent-registry.json");
  const artifactPath = "/sessions/cache.jsonl";
  let snapshotLoads = 0;
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "sqlite",
    onSqliteSnapshotLoad: () => { snapshotLoads += 1; },
  });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T00:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:deployment-window",
      process: { pid: 101, startIdentity: "runtime-before-restart" },
      eventCursor: 17,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: "structured-host:runtime-before-restart",
    pendingAction: null,
  });
  registry.readOnlySnapshot();
  const baseline = snapshotLoads;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "sqlite-deployment-window-message",
    text: "continue through runtime synchronization",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    startupFailed: () => false,
  });

  expect(result).toMatchObject({ ok: true, structured: true, outcome: "held" });
  expect(snapshotLoads).toBe(baseline);
});

test("a send admitted while another process holds the registry write lock waits off the event loop, correlated with its operation, and is commanded once", async () => {
  /* Review of incident 2026-10-06: the reservation and the claim of an
     ordinary send still spun for the registry lock on the Viewer's loop, so
     every other conversation and the watchdog waited with it, and the wait
     was recorded with no operation. */
  const filename = path.join(sandbox, "admission-lock.json");
  const sqliteFilename = path.join(sandbox, "admission-lock.sqlite");
  const artifactPath = "/sessions/admission-lock.jsonl";
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const generation = conversation.generations.at(-1)!;
  const commands: string[] = [];
  const client = {
    readSession: async () => ({ conversationId: conversation.id, artifactPath,
      sessionKey: { engine: "codex", sessionId: generation.id },
      hostKind: "codex-app-server", host: "hosted", turn: "idle",
      capabilities: { steer: true, structuredAttention: true } }),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command.operationId);
      return { operationId: command.operationId, replayed: false,
        receipt: { operationId: command.operationId, idempotencyKey: command.idempotencyKey, status: "queued", reason: null } };
    },
  } as unknown as RuntimeHostClient;
  resetBlockingWaitsForTests(() => {});
  const holder = registryLockHolder(sqliteFilename);
  try {
    await holder.hold();
    const { value: result } = await whileRegistryWriterHeld(holder, () => enqueueStructuredMessage({
      path: artifactPath, conversationId: conversation.id,
      text: "admitted behind another writer", clientMessageId: "admission-lock-key", policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: () => {}, requestMigrationTick: () => {}, progress: null }));
    expect(result).toMatchObject({ ok: true, outcome: "queued" });
    const operationId = (result as { operationId: string }).operationId;
    expect(commands).toEqual([operationId]);
    const reservations = Object.values(registry.snapshot().heldDeliveries).filter((delivery) => delivery.clientMessageId === "admission-lock-key");
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({ state: "delivery-uncertain", attempts: 1, command: { operationId } });
    const diagnostics = blockingWaitDiagnostics();
    const waited = diagnostics.longest.filter((sample) => sample.site === "registry-lock-async");
    expect(waited.length).toBeGreaterThan(0);
    for (const sample of waited) {
      expect(sample).toMatchObject({ synchronous: false, operationId });
      expect(["delivery.admit", "delivery.claim"]).toContain(sample.label!);
    }
    expect(waited.every(sample => sample.synchronous === false)).toBe(true);
    // The held-writer probe checks timer progress and zero native busy timeouts;
    // diagnostic durations also include time the runner spent descheduled.
  } finally {
    await holder.close();
    registry.close();
  }
});

function hostedSession(conversationId: string, artifactPath: string, sessionId: string, engine: "claude" | "codex", host: "hosted" | "dead", imageInput?: ReturnType<typeof runtimeImageCapability>) {
  return {
    conversationId, artifactPath,
    sessionKey: { engine, sessionId },
    hostKind: engine === "codex" ? "codex-app-server" : "claude-broker", host, turn: "idle",
    capabilities: { steer: engine === "codex", structuredAttention: true, ...(imageInput ? { imageInput } : {}) },
  };
}

test("an image reserved before a dead host recovers, whose rejection the lock refused, ends with the payload's rejection and reaches no host", async () => {
  /* docs/design/delivery-progress-and-drain.md, Note 2: a refused ending of a
     payload the recovered host cannot take answers held, and the drain
     enforces the same rejection before any command. */
  const made = sqliteRegistryFixture("llv-payload-refusal", { sqliteWriterDeadlineMs: 150 });
  const holder = registryLockHolder(made.sqliteFilename);
  const registry = made.registry;
  try {
    const artifactPath = "/sessions/payload-refusal.jsonl";
    const conversation = registry.ensureConversation("claude", artifactPath, "default");
    const generation = conversation.generations.at(-1)!;
    const imageRef = { sha256: "d".repeat(64), mime: "image/png" as const, bytes: 67 };
    const tooSmall = { ...runtimeImageCapability("claude", true), maxEncodedBytesPerRequest: 1 };
    let recovered = false;
    let commands = 0;
    const client = {
      readSession: async () => hostedSession(conversation.id, artifactPath, generation.id, "claude", recovered ? "hosted" : "dead", recovered ? tooSmall : undefined),
      command: async () => { commands += 1; throw new Error("a rejected payload reached the host"); },
      operationStatus: async () => null,
    } as unknown as RuntimeHostClient;
    const result = await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId: "payload-refused",
      text: "",
      images: [{ base64: Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex").toString("base64"), mime: "image/png" }],
    }, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
      recover: async () => {
        recovered = true;
        await holder.hold(500);
        return { target: null, path: artifactPath, conversationId: conversation.id as never, spawned: true };
      },
      storeImages: () => [imageRef],
      previewImageRefs: () => [imageRef],
    });
    expect(result).toMatchObject({ ok: true, outcome: "held" });
    const operationId = (result as { operationId: string }).operationId;
    expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{ state: "assigned", command: { operationId } }]);

    await new Promise((resolve) => setTimeout(resolve, 600));
    await drainHeldDeliveries(conversation.id, {
      async deliver({ delivery, path: deliveryPath, clientMessageId }) {
        return await deliverHeldStructuredMessage({
          conversationId: conversation.id, path: deliveryPath, deliveryId: delivery.id, clientMessageId,
          text: delivery.text, command: delivery.command, imageRefs: delivery.runtimeImages,
        }, { enabled: () => true, client: () => client, registry: () => registry, kick: () => {} }) ?? "delivery-uncertain";
      },
    }, registry);
    expect(commands).toBe(0);
    const owner = registry.snapshot().deliveryOperationOwners[operationId]!;
    expect(owner).toMatchObject({ terminalState: "failed", terminalDisposition: "lost", terminalReason: "runtime image request encoding is too large" });
  } finally {
    await holder.close();
    registry.close();
    made.cleanup();
  }
});

test("a rejected admission's settle and a refused requeue wait off the loop and leave the reservation for a later pass", async () => {
  const made = sqliteRegistryFixture("llv-admission-writes", { sqliteWriterDeadlineMs: 150 });
  const holder = registryLockHolder(made.sqliteFilename);
  const registry = made.registry;
  try {
    const artifactPath = "/sessions/admission-writes.jsonl";
    const conversation = registry.ensureConversation("codex", artifactPath, "default");
    const generation = conversation.generations.at(-1)!;
    let answer: "rejected" | "queued" = "rejected";
    const client = {
      readSession: async () => hostedSession(conversation.id, artifactPath, generation.id, "codex", "hosted"),
      command: async (command: { operationId: string; idempotencyKey: string }) => {
        if (answer === "rejected") await holder.hold(300);
        return { operationId: command.operationId, replayed: false,
          receipt: { operationId: command.operationId, idempotencyKey: command.idempotencyKey, status: answer, reason: answer === "rejected" ? "no-claim" : null } };
      },
    } as unknown as RuntimeHostClient;
    resetBlockingWaitsForTests(() => {});
    const { value: rejected } = await whileRegistryWriterHeld(holder, () => enqueueStructuredMessage({
      path: artifactPath, conversationId: conversation.id, clientMessageId: "rejected-settle", text: "rejected", policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: () => {}, requestMigrationTick: () => {} }), { release: false, alreadyHeld: false });
    expect(rejected).toMatchObject({ ok: false, status: 409 });

    await holder.release();
    const rejectedOperation = (rejected as { operationId: string }).operationId;
    expect(blockingWaitDiagnostics().longest.find((sample) => sample.label === "delivery.settle")).toMatchObject({ synchronous: false, operationId: rejectedOperation });
    expect(blockingWaitDiagnostics().sites["registry-lock"]?.synchronousCount ?? 0).toBe(0);

    /* A claim that came back empty is requeued; the lock refuses the requeue,
       and the reservation stays assigned for the drain. */
    answer = "queued";
    const progress = new DeliveryProgressStore(null);
    const emptyClaim = new Proxy(registry, {
      get(target, property) {
        if (property === "beginDeliveryAttemptOffLoop") {
          return async () => { await holder.hold(500); return { acquired: true as const, value: null }; };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const held = await enqueueStructuredMessage({
      path: artifactPath, conversationId: conversation.id, clientMessageId: "requeue-refused", text: "requeue", policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => emptyClaim, kick: () => {}, requestMigrationTick: () => {}, progress });
    expect(held).toMatchObject({ ok: true, outcome: "held" });
    const heldOperation = (held as { operationId: string }).operationId;
    expect(registry.pendingDeliveries(conversation.id).find((item) => item.command.operationId === heldOperation)).toMatchObject({ state: "assigned", attempts: 0 });
    expect(progress.get(heldOperation)).toMatchObject({ waitReason: "checking", originalKey: "requeue-refused" });
    expect(progress.get(heldOperation)!.detail).toContain("requeue");
  } finally {
    await holder.close();
    registry.close();
    made.cleanup();
  }
});


for (const writerRefused of [false, true]) test(`owner relay authorization lost during delivery claim (${writerRefused ? "writer refused" : "writer available"})`, async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "owner-first-prompt-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const artifactPath = path.join(cwd, "owner.jsonl");
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const generation = conversation.generations.at(-1)!;
  registry.upsert({ key: { engine: "codex", sessionId: generation.id }, artifactPath,
    cwd, accountId: "default", status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:owner-fixture", process: { pid: 101, startIdentity: "owner-fixture" },
      eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "structured-host:owner-fixture", pendingAction: null });
  let allowed = true, commands = 0, checked = false;
  const claim = registry.beginDeliveryAttemptOffLoop.bind(registry);
  const spy = spyOn(registry, "beginDeliveryAttemptOffLoop").mockImplementation(async (...args) => {
    const result = await claim(...args); allowed = false; return result;
  });
  const write = registry.deliveryWrite.bind(registry);
  const writer = spyOn(registry, "deliveryWrite").mockImplementation(async (...args) => {
    if (writerRefused && args[0].label === "delivery.owner-cutoff") return { acquired: false };
    return write(...args);
  });
  const client = { readSession: async () => ({ conversationId: conversation.id, artifactPath,
    sessionKey: { engine: "codex", sessionId: generation.id }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    capabilities: { steer: true, structuredAttention: true } }),
    command: async () => { commands++; throw Error("revoked first prompt dispatched"); },
  } as unknown as RuntimeHostClient;
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: "owner-first-prompt", operationId: "owner-first-prompt", text: "Owner instruction" }, {
      registry: () => registry, client: () => client, enabled: () => true, kick: () => {},
      authorizeDispatch: () => { checked = true; if (!allowed) throw Error("owner relay revoked"); },
    });
    expect(checked).toBe(true); expect(commands).toBe(0);
    if (writerRefused) {
      expect(result).toMatchObject({ ok: false, status: 503, transportUncertain: true });
      expect(Object.values(registry.snapshot().heldDeliveries)).toEqual(expect.arrayContaining([expect.objectContaining({ state: "delivery-uncertain" })]));
    } else {
      expect(result).toMatchObject({ ok: false, status: 403, error: "autonomous first prompt authorization revoked" });
      expect(Object.values(registry.snapshot().heldDeliveries)).toEqual(expect.arrayContaining([expect.objectContaining({ state: "failed", text: "" })]));
      expect(result && "transportUncertain" in result).toBe(false);
    }
  } finally { spy.mockRestore(); writer.mockRestore(); registry.close(); }
});

test("a role-memory revision conflict during first-message claim stays retryable", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "role-memory-first-prompt-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const artifactPath = path.join(cwd, "session.jsonl");
  const memory = roleMemoryCollection(true)!;
  memory.boundedPatch(1, tx => tx.put({
    kind: "rule", id: "r:first-prompt-claim-race", scope: "machine", rule: "old filtered prompt rule",
    why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
      attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
    createdAt: "2026-10-20T00:00:00Z", changedAt: "2026-10-20T00:00:00Z",
  }));
  const revision = roleMemoryRevisionToken();
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const generation = conversation.generations.at(-1)!;
  registry.upsert({ key: { engine: "codex", sessionId: generation.id }, artifactPath, cwd, accountId: "default",
    status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:privacy-fixture", process: { pid: 101, startIdentity: "privacy-fixture" },
      eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "structured-host:privacy-fixture", pendingAction: null });
  let commands = 0;
  let claimCompleted = false;
  const claim = registry.beginDeliveryAttemptOffLoop.bind(registry);
  const claimed = spyOn(registry, "beginDeliveryAttemptOffLoop").mockImplementation(async (...args) => {
    const result = await claim(...args);
    memory.boundedPatch(1, tx => tx.put({
      kind: "rule", id: "r:first-prompt-claim-race", scope: "machine", rule: "new filtered prompt rule",
      why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
        attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
      createdAt: "2026-10-20T00:00:00Z", changedAt: "2026-10-20T00:00:01Z",
    }));
    claimCompleted = true;
    return result;
  });
  const client = { readSession: async () => ({ conversationId: conversation.id, artifactPath,
    sessionKey: { engine: "codex", sessionId: generation.id }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    capabilities: { steer: true, structuredAttention: true } }),
    command: async () => { commands++; throw new Error("privacy-conflicted prompt reached the host"); },
  } as unknown as RuntimeHostClient;
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: "role-memory-first-prompt", operationId: "role-memory-first-prompt", text: "Filtered stage prompt",
      roleMemoryRevision: revision,
    }, { registry: () => registry, client: () => client, enabled: () => true, kick: () => {},
      authorizeDispatch: () => { if (roleMemoryRevisionToken() !== revision) throw new RoleMemoryChanged(); } });
    expect(claimed).toHaveBeenCalled();
    expect(commands).toBe(0);
    expect(result).toMatchObject({ ok: false, status: 409, error: "Role-memory privacy changed; retrying before dispatch" });
    expect(claimCompleted).toBe(true);
    expect(Object.values(registry.snapshot().heldDeliveries)).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: "failed", text: "" }),
    ]));
  } finally {
    claimed.mockRestore();
    memory.boundedPatch(1, tx => tx.delete("r:first-prompt-claim-race"));
    registry.close();
  }
});

test("recovery fences a revoked owner's retained first prompt even while cancellation writes are refused", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "owner-recovery-cutoff-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, clientAttemptId: "relay-owner-revoked-recovery", transport: "structured" });
  if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
  const conversationId = begun.receipt.conversationId;
  const delivery = registry.holdDelivery(conversationId, "Revoked owner instruction", `spawn_${begun.receipt.launchId}`, "text", [], null,
    { operationId: `spawn_message_${begun.receipt.launchId}` });
  let refused = true, commands = 0;
  const write = registry.deliveryWrite.bind(registry);
  const writer = spyOn(registry, "deliveryWrite").mockImplementation(async (...args) => {
    if (refused && args[0].label === "delivery.owner-cutoff") return { acquired: false };
    return write(...args);
  });
  const client = { command: async () => { commands++; throw Error("revoked recovery dispatched"); },
    readSession: async () => { throw Error("revoked recovery inspected a host"); } } as unknown as RuntimeHostClient;
  const request = { deliveryId: delivery.id, clientMessageId: delivery.clientMessageId!, path: "", conversationId, text: delivery.text, command: delivery.command, reconcileUncertain: true };
  try {
    expect(await deliverHeldStructuredMessage(request, { registry: () => registry, client: () => client, enabled: () => true })).toMatchObject({ outcome: "held" });
    expect(commands).toBe(0); expect(registry.readOnlySnapshot().heldDeliveries[delivery.id]!.text).toBe("Revoked owner instruction");
    refused = false;
    expect(await deliverHeldStructuredMessage(request, { registry: () => registry, client: () => client, enabled: () => true })).toBe("failed");
    expect(commands).toBe(0); expect(registry.readOnlySnapshot().heldDeliveries[delivery.id]).toMatchObject({ state: "failed", text: "" });
  } finally { writer.mockRestore(); registry.close(); }
});
