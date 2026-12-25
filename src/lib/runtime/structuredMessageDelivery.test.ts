import { Database } from "bun:sqlite";
import { defaultRegistrySqliteFilename } from "@/lib/agent/registryBackendIdentity";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { statePath } from "@/lib/configDir";

import { AgentRegistry, RegistryWriterBusyError } from "@/lib/agent/registry";
import { RoleMemoryChanged } from "@/lib/memory/privacy";
import { RuntimeJournal } from "@/runtime-host/journal";
import { drainHeldDeliveries, reconcileMigrations } from "@/lib/accounts/migration/coordinator";
import { emptyLaunchProfile, type HeldDelivery } from "@/lib/accounts/migration/contracts";
import { conversationDeliverabilityFromRecord } from "@/lib/conversation/deliverability";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { RUNTIME_IDEMPOTENCY_KEY_LIMIT, type RuntimeSnapshot } from "./contracts";
import { MAX_STRUCTURED_IMAGE_ENCODED_BYTES, RuntimeImageStore, runtimeImageCapability } from "./runtimeImageStore";
import { structuredContentDigest, type StructuredImageRef } from "./structuredContent";

import { sendReceiptFor } from "./sendSettlement";
import { DeliveryProgressStore } from "./deliveryProgress";
import { deliverHeldStructuredMessage, enqueueStructuredMessage, idleContinuationDeliveryRetryable, idleContinuationDeliveryRetryEvidence } from "./structuredMessageDelivery";
import { recoverDeadStructuredConversation } from "./structuredRecovery";

const artifactPath = "/sessions/11111111-1111-\x34111-8111-111111111111.jsonl";
const conversationId = "conversation_11111111-1111-\x34111-8111-111111111111";
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-message-"));
let registryNumber = 0;
const PNG_BASE64 = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex").toString("base64");
const SECOND_PNG_BASE64 = Buffer.concat([Buffer.from(PNG_BASE64, "base64"), Buffer.from([1])]).toString("base64");

afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function registryWithConversation(accountId = "default", engine: "codex" | "claude" = "codex", sqliteMode?: "off" | "sqlite") {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`), undefined, undefined, { sqliteMode });
  registry.reconcileConversations([{
    engine,
    path: artifactPath,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T00:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  return { registry, conversation };
}

function recordStructuredOwner(registry: AgentRegistry, conversation: ReturnType<typeof registryWithConversation>["conversation"]): void {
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
}

function snapshot(ownedConversationId = conversationId, engine: "codex" | "claude" = "codex", imageSupported = false): RuntimeSnapshot {
  return {
    schemaVersion: 1,
    snapshotSeq: 1,
    retentionFloorSeq: 0,
    serverTime: "2026-07-13T00:00:00.000Z",
    runtime: { hostEpoch: 1, health: "ready" },
    filesRevision: 0,
    sessions: [{
      conversationId: ownedConversationId,
      sessionKey: { engine, sessionId: "11111111-1111-\x34111-8111-111111111111" },
      hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      revision: 1,
      attentionIds: [],
      recentReceipts: [],
      accountId: null,
      parentConversationId: null,
      flowId: null,
      workflowId: null,
      cwd: "/repo",
      artifactPath,
      capabilities: {
        steer: engine === "codex",
        structuredAttention: true,
        imageInput: runtimeImageCapability(engine, imageSupported),
      },
      activeTurnId: null,
    }],
    attentions: [],
    recentOperations: [],
    edges: [],
    flows: [],
    workflows: [],
    tasks: [],
    deployments: [],
  };
}

test.each(["allowed", "deadline", "deadline-json", "deadline-settlement-held", "deadline-json-settlement-held", "revoked", "role-memory", "role-memory-journaled", "role-memory-unknown"] as const)("dispatch authorization preserves the %s outcome", async scenario => {
  const { registry, conversation } = registryWithConversation("default", "codex", scenario.startsWith("deadline-json") ? "off" : undefined);
  const journal = new RuntimeJournal(path.join(sandbox, `authorization-${scenario}.sqlite`), { structuredHosts: true });
  let commands = 0;
  const writeNow = registry.deliveryWriteNow.bind(registry);
  const immediateWriter = spyOn(registry, "deliveryWriteNow").mockImplementation((correlation, commit, options) =>
    scenario.endsWith("settlement-held") && correlation.label === "delivery.admission-cutoff"
      ? { acquired: false as const } : writeNow(correlation, commit, options));
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    operationStatus: async id => {
      if (scenario === "role-memory-unknown") throw new Error("journal unavailable");
      return journal.operationResult(id);
    },
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commands += 1;
      return journal.executeOperation(command);
    },
  } as RuntimeHostClient;
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: `authorization-${scenario}`, operationId: `authorization-${scenario}`, text: "Stage work",
    }, {
      enabled: () => true, registry: () => registry, client: () => client, kick: () => {},
      authorizeDispatch: async () => {
        if (scenario.startsWith("deadline")) throw new RegistryWriterBusyError("spawn admission", "lane deadline exhausted");
        if (scenario === "revoked") throw new Error("authority revoked");
        if (scenario.startsWith("role-memory")) {
          if (scenario === "role-memory-journaled") {
            const delivery = Object.values(registry.snapshot().heldDeliveries)[0]!;
            journal.executeOperation({ ...delivery.command, kind: "send", conversationId: conversation.id,
              idempotencyKey: delivery.command.operationId, text: "Stage work",
              contentDigest: structuredContentDigest({ text: "Stage work", images: [] }) });
          }
          throw new RoleMemoryChanged();
        }
      },
    });
    if (scenario === "allowed") {
      expect(commands).toBe(1);
      expect(journal.operationResult(`authorization-${scenario}`)).not.toBeNull();
      return;
    }
    expect(commands).toBe(0);
    if (scenario === "role-memory-journaled") expect(journal.operationResult(`authorization-${scenario}`)).not.toBeNull();
    else expect(journal.operationResult(`authorization-${scenario}`)).toBeNull();
    expect(result).toMatchObject({ ok: false, status: scenario.startsWith("deadline") ? 503 : scenario === "revoked" ? 403 : 409 });
    expect(result).not.toHaveProperty("transportUncertain");
    const reopened = new AgentRegistry(registry.filename);
    try {
      const failed = Object.values(reopened.snapshot().heldDeliveries).find(row => row.command.operationId === `authorization-${scenario}`)!;
      expect(failed.state).toBe(scenario.endsWith("settlement-held") ? "delivery-uncertain" : "failed");
      if (scenario === "deadline" || scenario === "deadline-json") {
        expect(result).toMatchObject({ error: new RegistryWriterBusyError("spawn admission", "lane deadline exhausted").message });
        expect(failed.error).toContain("lane deadline exhausted");
        expect(sendReceiptFor(reopened.snapshot(), failed.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
        expect(Object.values(reopened.snapshot().deliveryOperationOwners).map(owner => owner.terminalDisposition)).toEqual(["lost"]);
      } else if (scenario.endsWith("settlement-held")) {
        expect(result).toMatchObject({ operationId: failed.command.operationId });
        expect(result && !result.ok && result.error).toContain("failure settlement awaits the registry writer");
        expect(sendReceiptFor(reopened.snapshot(), failed.command.operationId)).toMatchObject({ state: "in-flight", resend: null });
        expect(Object.values(reopened.snapshot().deliveryOperationOwners).map(owner => owner.terminalDisposition)).not.toContain("lost");
      } else {
        expect(result).toMatchObject({ error: scenario === "revoked"
          ? "autonomous first prompt authorization revoked" : "Role-memory privacy changed; retrying before dispatch" });
        if (scenario.startsWith("role-memory")) {
          expect(Object.values(reopened.snapshot().deliveryOperationOwners).map(owner => owner.terminalDisposition))
            .toEqual([scenario === "role-memory" ? "lost" : "unverified"]);
          expect(failed.error).toBe(new RoleMemoryChanged().message + (scenario === "role-memory" ? ""
            : "; a prior delivery attempt may have been delivered because its journal outcome is unknown"));
        }
      }
    } finally { reopened.close(); }
  } finally { immediateWriter.mockRestore(); journal.close(); registry.close(); }
});

test.each(["deadline", "role-memory"] as const)("an admission %s on a same-key resend keeps the earlier attempt's unknown fate", async mode => {
  const { registry, conversation } = registryWithConversation();
  const journal = new RuntimeJournal(path.join(sandbox, `authorization-${mode}-resend.sqlite`), { structuredHosts: true });
  let commands = 0;
  const admissions: string[] = [];
  let authorizations = 0;
  const session = snapshot(conversation.id).sessions[0]!;
  session.sessionKey.sessionId = conversation.generations.at(-1)!.id;
  session.writerClaim = "fixture:1";
  journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: { ...session } });
  const client = {
    readSession: async () => journal.readSession({ conversationId: conversation.id }),
    operationStatus: async () => { throw new Error("journal status unavailable"); },
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commands += 1;
      const admitted = journal.executeOperation(command);
      admissions.push(admitted.receipt.status);
      expect(admitted.receipt.status).toBe("queued");
      expect(journal.transitionOperation(admitted.operationId, "delivering").receipt.status).toBe("delivering");
      expect(journal.transitionOperation(admitted.operationId, "delivered").receipt.status).toBe("delivered");
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
  } as unknown as RuntimeHostClient;
  const request = { path: artifactPath, conversationId: conversation.id,
    clientMessageId: `authorization-${mode}-resend`, operationId: `authorization-${mode}-resend`, text: "Stage work" };
  const dependencies = () => ({
    enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress: new DeliveryProgressStore(null),
    authorizeDispatch: async () => {
      authorizations += 1;
      if (authorizations > 1) throw mode === "role-memory" ? new RoleMemoryChanged()
        : new RegistryWriterBusyError("spawn admission", "lane deadline exhausted");
    },
  });
  try {
    expect(await enqueueStructuredMessage(request, dependencies())).toMatchObject({ ok: false });
    expect(Object.values(registry.snapshot().heldDeliveries).map(row => row.state)).toEqual(["delivery-uncertain"]);
    const resent = await enqueueStructuredMessage(request, dependencies());
    expect(authorizations).toBe(2);
    expect(commands).toBe(1);
    expect(admissions).toEqual(["queued"]);
    expect(journal.operationResult(request.operationId)?.receipt.status).toBe("delivered");
    expect(resent).toMatchObject({ ok: false, status: mode === "deadline" ? 503 : 409 });
    if (mode === "deadline") {
      expect(resent).toMatchObject({ operationId: request.operationId });
      expect(resent && !resent.ok && resent.error).toContain("a prior delivery attempt may have been delivered");
    }
    expect(Object.values(registry.snapshot().heldDeliveries)[0]!.error).toContain("a prior delivery attempt may have been delivered");
    const reopened = new AgentRegistry(registry.filename);
    try {
      expect(sendReceiptFor(reopened.snapshot(), request.operationId)).toMatchObject({ duplicateRisk: true, resend: "verify-first" });
      expect(Object.values(reopened.snapshot().deliveryOperationOwners).map(owner => owner.terminalDisposition)).toEqual(["unverified"]);
    } finally { reopened.close(); }
  } finally { journal.close(); registry.close(); }
});

test.each([
  ["authorization", "lost-ack", "off"], ["settlement", "lost-ack", "off"],
  ["authorization", "delivered", "off"], ["settlement", "delivered", "off"],
  ["mutation", "lost-ack", "off"], ["mutation", "delivered", "off"],
  ["authorization", "lost-ack", "sqlite"], ["settlement", "lost-ack", "sqlite"],
  ["authorization", "delivered", "sqlite"], ["settlement", "delivered", "sqlite"],
] as const)("a cross-process claim at %s preserves its %s fate at an older admission cutoff (%s)", async (pauseAt, outcome, sqliteMode) => {
  const { registry, conversation } = registryWithConversation("default", "codex", sqliteMode);
  const journalFile = path.join(sandbox, `concurrent-cutoff-${pauseAt}-${outcome}-${sqliteMode}.sqlite`);
  const journalOptions = { structuredHosts: true, now: () => Date.parse("2026-07-13T00:00:00Z") };
  const journal = new RuntimeJournal(journalFile, journalOptions);
  const session = snapshot(conversation.id).sessions[0]!;
  session.sessionKey.sessionId = conversation.generations.at(-1)!.id;
  session.writerClaim = "fixture:1";
  journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: { ...session } });
  journal.close();
  const filename = registry.filename;
  registry.close();

  const ready = Promise.withResolvers<void>();
  const contending = Promise.withResolvers<void>();
  const child = (mode: string) => Bun.spawn([
    process.execPath, path.join(import.meta.dir, "fixtures", "structuredAdmissionCutoffWriter.ts"),
    filename, journalFile, artifactPath, mode, pauseAt,
  ], {
    env: { ...process.env, LLV_AGENT_REGISTRY_SQLITE: sqliteMode }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    ipc: message => {
      if (message === "paused") ready.resolve();
      if (message === "contending") contending.resolve();
    },
  });
  const finish = async (worker: ReturnType<typeof child>) => {
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return JSON.parse(stdout);
  };
  const first = child("cutoff");
  let second: ReturnType<typeof child> | undefined;
  try {
    await Promise.race([ready.promise, first.exited.then(() => { throw new Error("cutoff writer exited before pausing"); })]);
    second = child(outcome);
    const secondFinished = finish(second);
    // At the mutation boundary the JSON writer claim may prevent the peer
    // from dispatching. Release only after it contends or finishes enqueue.
    const blockedByCutoff = pauseAt === "mutation"
      && await Promise.race([contending.promise.then(() => true), secondFinished.then(() => false)]);
    if (pauseAt !== "mutation") expect(await secondFinished).toMatchObject({ commands: 1, result: { ok: outcome === "delivered" } });
    first.stdin.write("release\n");
    first.stdin.end();
    expect(await finish(first)).toMatchObject({ commands: 0, result: { ok: false, status: 503, operationId: "concurrent-cutoff" } });
    const competing = await secondFinished;
    const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
    const persistedJournal = new RuntimeJournal(journalFile, journalOptions);
    try {
      const persisted = reopened.snapshot();
      if (pauseAt === "mutation" && competing.commands === 0) {
        expect(persistedJournal.operationResult("concurrent-cutoff")).toBeNull();
        expect(sendReceiptFor(persisted, "concurrent-cutoff")).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
        expect(Object.values(persisted.deliveryOperationOwners).map(owner => owner.terminalDisposition)).toEqual(["lost"]);
        return;
      }
      expect(competing).toMatchObject({ commands: 1, result: { ok: outcome === "delivered" } });
      expect(Object.values(persisted.heldDeliveries).map(row => row.attempts)).toEqual([2]);
      expect(persistedJournal.operationResult("concurrent-cutoff")?.receipt.status).toBe("delivered");
      if (blockedByCutoff && outcome === "lost-ack") {
        // The peer dispatched only after the isolated cutoff committed. Its
        // own uncertain delivery stays in flight and offers no safe resend.
        expect(sendReceiptFor(persisted, "concurrent-cutoff")).toMatchObject({ state: "in-flight", resend: null });
        expect(Object.values(persisted.heldDeliveries).map(row => row.state)).toEqual(["delivery-uncertain"]);
        return;
      }
      expect(sendReceiptFor(persisted, "concurrent-cutoff")).toMatchObject(outcome === "delivered"
        ? { state: "delivered", duplicateRisk: false, resend: "not-needed" }
        : { state: "failed", duplicateRisk: true, resend: "verify-first" });
      expect(Object.values(persisted.deliveryOperationOwners).map(owner => owner.terminalDisposition))
        .toEqual([outcome === "delivered" ? "delivered" : "unverified"]);
    } finally { persistedJournal.close(); reopened.close(); }
  } finally {
    for (const worker of [first, second]) {
      if (!worker) continue;
      if (worker.exitCode === null) worker.kill();
      await worker.exited;
    }
  }
});

test("image storage scans outside the account lease and rechecks a racing reservation", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const images = new RuntimeImageStore(path.join(sandbox, "race-runtime-images"), { procSelfFdPaths: false });
  const scans: boolean[] = [];
  let raced = false;
  const read = fs.readdirSync;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]).includes("runtime-images")) {
      scans.push(fs.existsSync(statePath("account-selection.lock")));
      if (!raced) {
        raced = true;
        registry.holdDelivery(conversation.id, "Racing payload", "image-scan-race");
      }
    }
    return read(...args);
  }) as typeof fs.readdirSync);
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: "image-scan-race", text: "", images: [{ base64: PNG_BASE64, mime: "image/png" }],
    }, { enabled: () => true, registry: () => registry, kick: () => {}, storeImages: uploads => images.putMany(uploads),
      client: () => ({ readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)) }) as RuntimeHostClient });
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(scans.length).toBeGreaterThan(0);
    expect(scans).not.toContain(true);
    expect(Object.values(registry.readOnlySnapshot().heldDeliveries).filter(row => row.clientMessageId === "image-scan-race")).toHaveLength(1);
  } finally { scan.mockRestore(); registry.close(); }
});

test.each(["adopted", "rejected"] as const)("proactive delivery rechecks rejection after asynchronous authorization: %s", async phase => {
  const rejected = phase === "rejected";
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority, NOW } = await import("@/lib/tasks/proactive.fixture");
  const { registry, conversation } = registryWithConversation();
  try {
    const { task } = await admitProactiveTask(candidate(`delivery-${rejected}`), context(), undefined, authority());
    await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task), undefined, () => new Date(NOW).toISOString());
    registry.beginSpawnRequest({ engine: "codex", cwd: "/repo", transport: "structured", conversationId: conversation.id,
      origin: { kind: "operator" }, clientAttemptId: `adopted-delivery-${rejected}`, taskIds: [task.id],
      launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Continue the retained work" }) });
    let commands = 0;
    const key = `proactive-delivery-${rejected}`;
    const client = {
      readSession: sessionReader(async () => snapshot(conversation.id)),
      command: async (value: { operationId: string }) => {
        commands++;
        return { operationId: value.operationId, replayed: false, receipt: {
          operationId: value.operationId, idempotencyKey: key, conversationId: conversation.id, kind: "send",
          status: "queued", text: "Continue the retained work", at: new Date(NOW).toISOString(), revision: 1,
        } };
      },
    } as unknown as RuntimeHostClient;
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: key, text: "Continue the retained work" }, {
      enabled: () => true, registry: () => registry, client: () => client, kick: () => {},
      authorizeDispatch: async () => { if (rejected) await decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task)); },
    });
    expect(result?.ok).toBe(!rejected);
    expect(commands).toBe(rejected ? 0 : 1);
  } finally { registry.close(); }
});

test("Claude image-only admission stores refs and journals their content digest", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const imageRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  let command: Record<string, unknown> | null = null;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async (value: Record<string, unknown>) => {
      command = value;
      return {
        operationId: "op-image-only",
        replayed: false,
        receipt: {
          operationId: "op-image-only",
          idempotencyKey: "image-only-key",
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-15T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "image-only-key",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => [imageRef],
    previewImageRefs: () => [imageRef],
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "queued" });
  expect(command).toMatchObject({
    text: "",
    images: [imageRef],
    contentDigest: structuredContentDigest({ text: "", images: [imageRef] }),
  });
});

test("warm archived owner without a reservation replays through structured delivery without writes or resends", async () => {
  const { registry, conversation } = registryWithConversation("default", "codex", "sqlite");
  const text = "settled request";
  const clientMessageId = "archived-replay";
  const held = registry.holdDelivery(conversation.id, text, clientMessageId, "text", [],
    structuredContentDigest({ text, images: [] }));
  const operationId = held.command.operationId;
  registry.beginDeliveryAttempt(held.id, conversation.generations.at(-1)!.id);
  registry.recordDeliveryOutcome(held.id, "delivered");
  registry.discardDelivery(held.id);
  registry.archiveInactiveRows(10_000);
  const observer = new Database(defaultRegistrySqliteFilename(registry.filename), { readonly: true });
  try {
    expect(observer.query("SELECT archive_id FROM registry_cold WHERE collection='deliveryOperationOwners' AND row_key=?")
      .get(operationId)).not.toBeNull();
    expect(registry.snapshot().heldDeliveries[held.id]).toBeUndefined();
    expect(registry.snapshot().deliveryOperationOwners[operationId]!.terminalState).toBe("delivered");
    const store = (registry as unknown as {
      sqliteStore: { coldStable: { rows: Map<unknown, { owner?: { deliveryId: string } }> } };
    }).sqliteStore;
    expect([...store.coldStable.rows.values()].some(entry => entry.owner?.deliveryId === held.id)).toBe(true);
    let sends = 0;
    const client = {
      readSession: sessionReader(async () => snapshot(conversation.id)),
      command: async () => { sends++; throw new Error("unexpected send"); },
    } as unknown as RuntimeHostClient;
    const send = (body: string) => enqueueStructuredMessage({
      path: artifactPath, conversationId: conversation.id, clientMessageId, operationId, text: body,
    }, { enabled: () => true, registry: () => registry, client: () => client, kick: () => { sends++; } });
    const version = () => observer.query("PRAGMA data_version").get();
    const before = version();
    expect(await send(text)).toMatchObject({ ok: true, outcome: "delivered", operationId, receipt: { operationId } });
    expect(version()).toEqual(before);
    expect(await send("other content")).toMatchObject({ ok: false, outcome: "failed", status: 409 });
    expect(sends).toBe(0);
    expect(version()).toEqual(before);
  } finally { observer.close(); registry.close(); }
});

test("a changed-image replay of one client message id maps to a 409 reservation conflict", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const originalRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  const changedRef: StructuredImageRef = { sha256: "b".repeat(64), mime: "image/png", bytes: 91 };
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async (value: { operationId: string; idempotencyKey: string }) => {
      commands += 1;
      return {
        operationId: value.operationId,
        replayed: false,
        receipt: {
          operationId: value.operationId,
          idempotencyKey: value.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
  const request = (ref: StructuredImageRef) => enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "changed-image-replay",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => [ref],
    previewImageRefs: () => [ref],
    kick: () => {},
  });

  const first = await request(originalRef);
  expect(first).toMatchObject({ ok: true, outcome: "queued" });
  expect(commands).toBe(1);

  /* Same client message id, different image content: a typed reservation
     conflict surfaces as HTTP 409 and never reaches the host command plane. */
  const conflict = await request(changedRef);
  expect(conflict).toMatchObject({
    ok: false,
    outcome: "failed",
    status: 409,
    error: "client message id is already reserved for another request",
  });
  expect(commands).toBe(1);

  /* The original reservation survives the conflict untouched. */
  const reservation = Object.values(registry.snapshot().heldDeliveries)
    .find((held) => held.clientMessageId === "changed-image-replay");
  expect(reservation).toMatchObject({
    contentDigest: structuredContentDigest({ text: "", images: [originalRef] }),
    runtimeImages: [originalRef],
  });

  /* The exact replay stays idempotent after the rejected conflict. */
  const replay = await request(originalRef);
  expect(replay).toMatchObject({ ok: true });
});

test("an image send to a dead session recovers ownership first and enqueues exactly once", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const imageRef: StructuredImageRef = { sha256: "c".repeat(64), mime: "image/png", bytes: 67 };
  /* The dead projection advertises no image capability — judging the payload
     against it would 409 before recovery ever ran. */
  const deadSnapshot = snapshot(conversation.id, "claude", false);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  let snapshots = 0;
  let recoveries = 0;
  let stores = 0;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => {
      snapshots += 1;
      return snapshots === 1 ? deadSnapshot : snapshot(conversation.id, "claude", true);
    }),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command);
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "dead-recovery-image",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveries += 1;
      return { target: null, path: artifactPath, conversationId: conversation.id as never, spawned: true };
    },
    storeImages: () => { stores += 1; return [imageRef]; },
    previewImageRefs: () => [imageRef],
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "queued", spawned: true });
  expect(recoveries).toBe(1);
  expect(stores).toBe(1);
  expect(commands).toHaveLength(1);
});

test("a recovered Codex host with unknown image capability reaches the command queue for a fresh probe", async () => {
  const { registry, conversation } = registryWithConversation();
  const imageRef: StructuredImageRef = { sha256: "c".repeat(64), mime: "image/png", bytes: 67 };
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  let snapshots = 0;
  let stores = 0;
  let previews = 0;
  let commands = 0;
  const client = {
    /* The recovered projection is hosted while image capability remains
       unconfirmed. The host performs the authoritative retry. */
    readSession: sessionReader(async () => {
      snapshots += 1;
      return snapshots === 1 ? deadSnapshot : snapshot(conversation.id, "codex", false);
    }),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands += 1;
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "dead-recovery-text-only",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => ({ target: null, path: artifactPath, conversationId: conversation.id as never, spawned: true }),
    storeImages: () => { stores += 1; return [imageRef]; },
    previewImageRefs: () => { previews += 1; return [imageRef]; },
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "queued" });
  expect(stores).toBe(1);
  expect(previews).toBe(1);
  expect(commands).toBe(1);
  expect(Object.values(registry.snapshot().heldDeliveries)).toHaveLength(1);
});

test("a changed payload rejects before any blob publication even at full quota", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const originalRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  const changedRef: StructuredImageRef = { sha256: "b".repeat(64), mime: "image/png", bytes: 91 };
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands += 1;
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
  let stores = 0;
  const request = (ref: StructuredImageRef, storeImages: () => StructuredImageRef[]) => enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "preflight-conflict",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages,
    previewImageRefs: () => [ref],
    kick: () => {},
  });

  const first = await request(originalRef, () => { stores += 1; return [originalRef]; });
  expect(first).toMatchObject({ ok: true, outcome: "queued" });
  expect(stores).toBe(1);
  const reserved = structuredClone(registry.snapshot().heldDeliveries);

  /* The changed payload must reject on the digest preflight without touching
     the store at all: the stub simulates a full-quota store where any write
     attempt would fail, and the 409 arrives with zero writes, GC, registry
     mutation, or host commands. */
  const conflict = await request(changedRef, () => { throw new Error("runtime image storage quota exceeded"); });
  expect(conflict).toMatchObject({
    ok: false,
    outcome: "failed",
    status: 409,
    error: "client message id is already reserved for another request",
  });
  expect(commands).toBe(1);
  expect(registry.snapshot().heldDeliveries).toEqual(reserved);

  /* The exact replay stays idempotent and still publishes before reference. */
  const replay = await request(originalRef, () => { stores += 1; return [originalRef]; });
  expect(replay).toMatchObject({ ok: true });
  expect(stores).toBe(2);
});

test("a reservation race leaves publication cleanup to grace-period GC", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const winnerRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  const loserRef: StructuredImageRef = { sha256: "b".repeat(64), mime: "image/png", bytes: 91 };
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async () => { commands += 1; throw new Error("unexpected command"); },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "raced-admission",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    previewImageRefs: () => [loserRef],
    storeImages: () => {
      /* Simulate a concurrent writer in another process: it lands its own
         reservation for this key AFTER our preflight, DURING our blob
         publication. */
      new AgentRegistry(registry.filename).holdDelivery(
        conversation.id, "", "raced-admission", "runtime-images", [winnerRef],
        structuredContentDigest({ text: "", images: [winnerRef] }),
      );
      return [loserRef];
    },
    kick: () => {},
  });

  expect(result).toMatchObject({
    ok: false,
    outcome: "failed",
    status: 409,
    error: "client message id is already reserved for another request",
  });
  expect(commands).toBe(0);
  /* The winner's reservation is untouched. */
  const reservation = Object.values(new AgentRegistry(registry.filename).snapshot().heldDeliveries)
    .find((held) => held.clientMessageId === "raced-admission");
  expect(reservation).toMatchObject({ runtimeImages: [winnerRef] });
});

test("a spawn publication survives a later deduplicated admission conflict", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const imageRoot = path.join(sandbox, `spawn-publication-${registryNumber}`);
  const store = new RuntimeImageStore(imageRoot);
  const upload = { base64: PNG_BASE64, mime: "image/png" };
  /* The spawn route publishes before its deferred runtime command creates a
     durable reservation. A later raw admission deduplicates this blob. */
  const [spawnRef] = store.putMany([upload]);
  const winnerRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async () => { throw new Error("unexpected command"); },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "spawn-publication-conflict",
    text: "",
    images: [upload],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    previewImageRefs: () => [spawnRef!],
    storeImages: () => {
      const refs = store.putMany([upload]);
      new AgentRegistry(registry.filename).holdDelivery(
        conversation.id,
        "",
        "spawn-publication-conflict",
        "runtime-images",
        [winnerRef],
        structuredContentDigest({ text: "", images: [winnerRef] }),
      );
      return refs;
    },
    kick: () => {},
  });

  expect(result).toMatchObject({
    ok: false,
    outcome: "failed",
    status: 409,
    error: "client message id is already reserved for another request",
  });
  expect(store.read(spawnRef!)).toEqual(Buffer.from(PNG_BASE64, "base64"));
});

test("cross-process image publication leaves admission runnable and retains both winning payloads", async () => {
  const stateRoot = fs.mkdtempSync(path.join(sandbox, "cross-process-admission-"));
  const registry = new AgentRegistry(
    path.join(stateRoot, "agent-registry.json"),
    undefined,
    undefined,
    { sqliteMode: "off" },
  );
  const sharedArtifact = path.join(stateRoot, "shared-session.jsonl");
  registry.reconcileConversations([{
    engine: "claude",
    path: sharedArtifact,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-17T00:00:00.000Z",
  }]);

  const fixture = path.join(import.meta.dir, "fixtures", "structuredImageAdmissionWriter.ts");
  const marker = (name: string) => path.join(stateRoot, name);
  const aPublished = marker("a-published");
  const aRelease = marker("a-release");
  const cPublished = marker("c-published");
  const cRelease = marker("c-release");
  const child = (key: string, image: string, published = "-", release = "-") => Bun.spawn([
    process.execPath,
    fixture,
    stateRoot,
    sharedArtifact,
    key,
    image,
    published,
    release,
  ], {
    env: {
      ...process.env,
      LLV_STATE_DIR: stateRoot,
      LLV_AGENT_REGISTRY_SQLITE: "off",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const waitForFile = async (filename: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(filename)) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path.basename(filename)}`);
      await Bun.sleep(10);
    }
  };
  const finish = async (process: ReturnType<typeof child>) => {
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr || `structured image admission writer exited ${exitCode}`);
    return JSON.parse(stdout);
  };

  const writerA = child("admission-a", PNG_BASE64, aPublished, aRelease);
  let writerC: ReturnType<typeof child> | null = null;
  let writerB: ReturnType<typeof child> | null = null;
  try {
    await waitForFile(aPublished);
    expect(JSON.parse(fs.readFileSync(aPublished, "utf8"))).toEqual({ accountLeaseHeld: false });
    writerC = child("admission-b", PNG_BASE64, cPublished, cRelease);
    await waitForFile(cPublished);
    expect(JSON.parse(fs.readFileSync(cPublished, "utf8"))).toEqual({ accountLeaseHeld: false });
    writerB = child("admission-b", SECOND_PNG_BASE64);
    expect(await finish(writerB)).toMatchObject({ ok: true, outcome: "queued" });
    // Both publications remain paused. The conflicting request reserves its
    // own bytes first; the losing request must preserve the shared first blob.
    fs.writeFileSync(cRelease, "release\n");
    expect(await finish(writerC)).toMatchObject({ ok: false, status: 409, error: "client message id is already reserved for another request" });
    fs.writeFileSync(aRelease, "release\n");
    expect(await finish(writerA)).toMatchObject({ ok: true, outcome: "queued" });
    const persisted = new AgentRegistry(
      path.join(stateRoot, "agent-registry.json"),
      undefined,
      undefined,
      { sqliteMode: "off" },
    ).snapshot();
    const reservation = Object.values(persisted.heldDeliveries)
      .find((delivery) => delivery.clientMessageId === "admission-a");
    expect(reservation?.runtimeImages).toHaveLength(1);
    const otherReservation = Object.values(persisted.heldDeliveries)
      .find((delivery) => delivery.clientMessageId === "admission-b");
    expect(otherReservation?.runtimeImages).toHaveLength(1);
    expect(Object.keys(persisted.heldDeliveries)).toHaveLength(2);
    const store = new RuntimeImageStore(path.join(stateRoot, "runtime-images"));
    expect(store.read(reservation!.runtimeImages[0]!)).toEqual(Buffer.from(PNG_BASE64, "base64"));
    expect(store.read(otherReservation!.runtimeImages[0]!)).toEqual(Buffer.from(SECOND_PNG_BASE64, "base64"));
  } finally {
    fs.writeFileSync(aRelease, "release\n");
    fs.writeFileSync(cRelease, "release\n");
    for (const process of [writerA, writerC, writerB]) {
      if (process && process.exitCode === null) process.kill();
    }
    await Promise.all([writerA, writerC, writerB].map(process => process?.exited));
  }
}, 15_000);

test("one UTF-8 envelope bound rejects an oversized multibyte caption before storage, recovery, and reservation", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const deadSnapshot = snapshot(conversation.id, "claude", true);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  let recoveries = 0;
  let stores = 0;
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => deadSnapshot),
    command: async () => { commands += 1; throw new Error("unexpected command"); },
  } as unknown as RuntimeHostClient;
  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveries += 1;
      return { target: null, path: artifactPath, conversationId: conversation.id as never, spawned: false };
    },
    storeImages: () => { stores += 1; return []; },
    previewImageRefs: () => { stores += 1; return []; },
  };

  /* 10667 three-byte characters = 32001 UTF-8 bytes while only 10667 UTF-16
     units — the old length gate would have admitted this caption. */
  const oversized = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "envelope-multibyte-overflow",
    text: "€".repeat(10_667),
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, dependencies);

  expect(oversized).toMatchObject({ ok: false, outcome: "failed", status: 413 });
  expect(oversized).toMatchObject({ error: expect.stringContaining("32000-byte envelope") });
  expect(recoveries).toBe(0);
  expect(stores).toBe(0);
  expect(commands).toBe(0);
  expect(Object.values(registry.snapshot().heldDeliveries)).toEqual([]);
});

test("a caption at exactly the 32000-byte envelope boundary is admitted with images", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  const imageRef: StructuredImageRef = { sha256: "d".repeat(64), mime: "image/png", bytes: 67 };
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands += 1;
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 1,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
  /* 10666 three-byte characters plus two ASCII = exactly 32000 UTF-8 bytes. */
  const boundary = "€".repeat(10_666) + "aa";
  expect(Buffer.byteLength(boundary, "utf8")).toBe(32_000);

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "envelope-boundary",
    text: boundary,
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => [imageRef],
    previewImageRefs: () => [imageRef],
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "queued" });
  expect(commands).toBe(1);
});

/* #1771: the key the journal could never admit. Its bound is checked inside
   the journal's own admission, one step PAST the reservation — so an over-bound
   key used to reserve, claim its attempt, and then take the refusal as a throw
   from transport, leaving the claimed reservation at `delivery-uncertain` with
   nothing delivered and nothing able to prove it. A seat fenced behind such an
   attempt got no wakes for a day. Refused here instead, before anything is
   written. */
test("a client message id longer than the runtime journal admits is refused before any reservation is held (#1771)", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands += 1;
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "queued",
          text: "",
          imageCount: 0,
          at: "2026-09-18T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
  const dependencies = { enabled: () => true, client: () => client, registry: () => registry, kick: () => {} };
  const send = (clientMessageId: string) => enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId,
    text: "harvest the finished children",
  }, dependencies);

  const refused = await send(`over-bound-${"k".repeat(RUNTIME_IDEMPOTENCY_KEY_LIMIT)}`);
  expect(refused).toMatchObject({ ok: false, outcome: "failed", status: 400 });
  expect(refused).toMatchObject({ error: expect.stringContaining(`${RUNTIME_IDEMPOTENCY_KEY_LIMIT} characters`) });
  /* Nothing written, nothing claimed, nothing sent: the refusal is definitive,
     so the caller may compose a shorter key and send again. */
  expect(Object.values(registry.snapshot().heldDeliveries)).toEqual([]);
  expect(commands).toBe(0);

  /* The bound itself, exercised at its edge: a key AT the limit is a key the
     journal admits, so this guard must not take one character more than the
     journal does. */
  const boundary = "b".repeat(RUNTIME_IDEMPOTENCY_KEY_LIMIT);
  expect(await send(boundary)).toMatchObject({ ok: true, outcome: "queued" });
  expect(commands).toBe(1);
  expect(Object.values(registry.snapshot().heldDeliveries).map((row) => row.clientMessageId)).toEqual([boundary]);
});

test("stale structured image capability rejects before blob storage or command admission", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  let stores = 0;
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", false)),
    command: async () => { commands += 1; throw new Error("unexpected command"); },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "stale-image-capability",
    text: "",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => { stores += 1; return []; },
  });

  expect(result).toMatchObject({ ok: false, status: 409, error: "Structured image protocol is unavailable for this host." });
  expect(stores).toBe(0);
  expect(commands).toBe(0);
});

test("an over-limit encoded aggregate fails before blob storage or command admission", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  let stores = 0;
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
    command: async () => { commands += 1; throw new Error("unexpected command"); },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "oversized-image-aggregate",
    text: "",
    images: [{ base64: "A".repeat(MAX_STRUCTURED_IMAGE_ENCODED_BYTES + 4), mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => { stores += 1; return []; },
  });

  expect(result).toMatchObject({ ok: false, error: "runtime image request encoding is too large" });
  expect(stores).toBe(0);
  expect(commands).toBe(0);
});

test("structured message routing is inert while its gate is disabled", async () => {
  let called = false;
  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    {
      enabled: () => false,
      client: () => {
        called = true;
        return null;
      },
    },
  );

  expect(result).toBeNull();
  expect(called).toBe(false);
});

test("structured message routing fences failed startup when no persisted owner exists", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => null, registry: () => registry, startupFailed: () => true },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test("structured message routing fences a missing runtime client without startup failure evidence", async () => {
  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => null, startupFailed: () => false },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test.each(["delivered", "failed"] as const)("same-key injection replay returns its terminal journal %s receipt while the projection is open", async status => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const operationId = `terminal-injection-${status}`;
  const idempotencyKey = `terminal-injection-key-${status}`;
  const text = "terminal synthetic context";
  const held = registry.holdDelivery(conversation.id, text, idempotencyKey, "text", [], null,
    { operationId, kind: "inject", turnId: null });
  registry.beginDeliveryAttempt(held.id, conversation.generations.at(-1)!.id);
  const journal = new RuntimeJournal(path.join(sandbox, `${operationId}.sqlite`), { structuredHosts: true });
  journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
    conversationId: conversation.id,
    sessionKey: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
    writerClaim: "synthetic-writer", capabilities: { inject: true },
  } });
  const admitted = journal.executeOperation({ kind: "inject", turnId: null, operationId, conversationId: conversation.id,
    idempotencyKey, text, contentDigest: structuredContentDigest({ text, images: [] }) });
  expect(admitted.receipt.status).toBe("queued");
  journal.transitionOperation(operationId, "delivering", { reason: "delivering-owner:synthetic-executor@synthetic-writer" });
  const terminal = journal.transitionOperation(operationId, status, status === "failed" ? { reason: "synthetic refusal" } : {});
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    operationStatus: async (id: string) => journal.operationResult(id),
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
    command: async () => { throw new Error("terminal replay must not admit another operation"); },
  } as unknown as RuntimeHostClient;
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: idempotencyKey, operationId, kind: "inject", turnId: null, text }, {
      enabled: () => true, client: () => client, registry: () => registry,
      injectionAck: async () => { throw new Error("terminal journal evidence must answer before a writer wait"); },
      kick: () => {},
    });
    if (status === "delivered") {
      expect(result).toMatchObject({ ok: true, outcome: "delivered", operationId, receipt: terminal.receipt });
    } else {
      expect(result).toMatchObject({ ok: false, outcome: "failed", status: 409, operationId,
        error: "synthetic refusal", receipt: terminal.receipt });
    }
    expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{ state: "delivery-uncertain" }]);
    expect(journal.executeOperation({ kind: "inject", turnId: null, operationId: admitted.operationId, conversationId: conversation.id,
      idempotencyKey, text, contentDigest: structuredContentDigest({ text, images: [] }) }).replayed).toBe(true);
  } finally { journal.close(); }
});

test("a persisted structured current generation holds the exact send while the runtime client is absent", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let migrationTicks = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "deployment-window-message",
    text: "continue through runtime synchronization",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
    startupFailed: () => false,
  });

  expect(result).toMatchObject({
    ok: true,
    structured: true,
    target: conversation.id,
    outcome: "held",
  });
  expect(migrationTicks).toBe(1);
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "deployment-window-message",
    text: "continue through runtime synchronization",
    state: "assigned",
    generationId: conversation.generations.at(-1)!.id,
  }]);
});

test.each(["steer", "context"] as const)("a reopened synchronization hold replays the exact %s command", async mode => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "deployment-window-steer",
    operationId: "operation-deployment-window-steer",
    kind: mode === "steer" ? "steer" as const : "send" as const,
    policy: mode === "steer" ? "steer-if-active" as const : "context-or-queue" as const,
    ...(mode === "steer" ? { turnId: "turn-before-runtime-restart" } : {}),
    text: "amend the active turn after runtime recovery",
    hasImages: false,
  };

  expect(await enqueueStructuredMessage(request, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  })).toMatchObject({ ok: true, structured: true, outcome: "held" });

  const reopened = new AgentRegistry(registry.filename);
  const persisted = reopened.pendingDeliveries(conversation.id)[0]!;
  expect(persisted).toMatchObject({
    command: {
      operationId: request.operationId,
      kind: request.kind,
      policy: request.policy,
      ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    },
    requestDigest: expect.any(String),
  });

  let acceptedCommand: unknown;
  const receipt = {
    operationId: request.operationId,
    idempotencyKey: request.clientMessageId,
    conversationId: conversation.id,
    kind: request.kind,
    status: "delivered" as const,
    ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    at: "2026-07-13T00:00:00.000Z",
    revision: 2,
  };
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (command: unknown) => {
      acceptedCommand = command;
      return { operationId: request.operationId, replayed: false, receipt };
    },
    operationStatus: async () => ({ operationId: request.operationId, replayed: true, receipt }),
  } as unknown as RuntimeHostClient;
  const heldRequest = {
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: persisted.id,
    clientMessageId: request.clientMessageId,
    text: persisted.text,
    command: persisted.command,
  };

  expect(await deliverHeldStructuredMessage(heldRequest, {
    enabled: () => true,
    client: () => client,
    kick: () => {},
  })).toBe("delivered");
  expect(acceptedCommand).toEqual({
    operationId: request.operationId,
    conversationId: conversation.id,
    idempotencyKey: request.clientMessageId,
    kind: request.kind,
    policy: request.policy,
    ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    text: request.text,
    contentDigest: expect.any(String),
  });
});

test("a reopened synchronization hold rejects changed payload and command reuse", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const dependencies = {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  };
  const original = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "deployment-window-conflict",
    operationId: "operation-deployment-window-conflict",
    kind: "steer" as const,
    policy: "steer-if-active" as const,
    turnId: "turn-before-conflict",
    text: "retain the original draft",
    hasImages: false,
  };

  expect(await enqueueStructuredMessage(original, dependencies)).toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
  });
  const firstReservation = registry.pendingDeliveries(conversation.id)[0]!;
  const hydratedFirstReservation = {
    ...firstReservation,
    contentDigest: structuredContentDigest({
      text: firstReservation.text,
      images: firstReservation.runtimeImages,
    }),
  };
  const reopened = new AgentRegistry(registry.filename);
  const reopenedDependencies = { ...dependencies, registry: () => reopened };

  expect(await enqueueStructuredMessage({
    ...original,
    text: "changed caller draft",
  }, reopenedDependencies)).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    status: 409,
  });
  expect(await enqueueStructuredMessage({
    ...original,
    kind: "send",
  }, reopenedDependencies)).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    status: 409,
  });
  expect(await enqueueStructuredMessage({
    ...original,
    policy: "queue",
  }, reopenedDependencies)).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    status: 409,
  });
  expect(await enqueueStructuredMessage({
    ...original,
    turnId: null,
  }, reopenedDependencies)).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    status: 409,
  });
  expect(reopened.pendingDeliveries(conversation.id)).toEqual([hydratedFirstReservation]);

  expect(await enqueueStructuredMessage({
    ...original,
    operationId: "operation-from-refreshed-caller",
  }, reopenedDependencies)).toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
  });
  expect(reopened.pendingDeliveries(conversation.id)[0]).toMatchObject({
    id: firstReservation.id,
    text: firstReservation.text,
    command: firstReservation.command,
    requestDigest: firstReservation.requestDigest,
  });
});

test("a delivered tombstone rejects changed client-id reuse and preserves the caller draft", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const original = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "delivered-client-id-conflict",
    operationId: "operation-delivered-client-id-conflict",
    kind: "send" as const,
    policy: "queue" as const,
    turnId: null,
    text: "the delivered draft",
    hasImages: false,
  };
  const receipt = {
    operationId: original.operationId,
    idempotencyKey: original.clientMessageId,
    conversationId: conversation.id,
    kind: original.kind,
    status: "delivered" as const,
    turnId: "turn-delivered",
    at: "2026-07-13T00:00:00.000Z",
    revision: 2,
  };
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async () => ({ operationId: original.operationId, replayed: false, receipt }),
  } as unknown as RuntimeHostClient;

  expect(await enqueueStructuredMessage(original, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  })).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
  const tombstone = Object.values(registry.snapshot().heldDeliveries)[0]!;
  expect(tombstone).toMatchObject({ state: "delivered", text: "", requestDigest: expect.any(String) });

  const callerDraft = "the caller's changed draft";
  const conflict = await enqueueStructuredMessage({
    ...original,
    kind: "steer" as const,
    policy: "steer-if-active" as const,
    turnId: "turn-new",
    text: callerDraft,
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  });

  expect(conflict).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 409 });
  expect(callerDraft).toBe("the caller's changed draft");
  expect(registry.snapshot().heldDeliveries[tombstone.id]).toEqual(tombstone);
});

test("structured runtime synchronization keeps images and oversized text request-local", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const dependencies = {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
  };

  const image = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "runtime-window-image",
    text: "image caption",
    hasImages: true,
  }, dependencies);
  const oversized = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "runtime-window-oversized",
    text: "x".repeat(32_001),
    hasImages: false,
  }, dependencies);

  expect(image).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 409 });
  expect(oversized).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 413 });
  expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
});

test("structured message routing fences when the snapshot and registry have no current owner", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const client = {
    readSession: sessionReader(async () => ({ ...snapshot(), sessions: [] })),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => client, registry: () => registry },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test("structured message routing fences a failed startup snapshot without persisted ownership", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const client = {
    readSession: sessionReader(async () => { throw new Error("startup adoption failed"); }),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => client, registry: () => registry, startupFailed: () => true },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test("structured message routing fences a transient snapshot failure", async () => {
  const client = {
    readSession: sessionReader(async () => { throw new Error("runtime socket timed out"); }),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => client, startupFailed: () => false },
  );

  expect(result).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    status: 503,
  });
});

test("a persisted structured current generation holds the send after a runtime snapshot failure", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let migrationTicks = 0;
  const client = {
    readSession: sessionReader(async () => { throw new Error("runtime host is unavailable"); }),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "snapshot-window-message",
    text: "retain this snapshot-window send",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
    startupFailed: () => false,
  });

  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect(migrationTicks).toBe(1);
  const pending = registry.pendingDeliveries(conversation.id);
  expect(pending).toMatchObject([{
    clientMessageId: "snapshot-window-message",
    text: "retain this snapshot-window send",
    state: "assigned",
  }]);
  /* #1131: a hold is an ACCEPTED send with a durable reservation, so it answers
     with the operation id that reservation carries. Without it a hold was the
     one acceptance nobody could ever ask about afterwards, and `queued` went
     back to being the last thing said about a send. */
  const heldOperationId = (result as { operationId?: string }).operationId;
  expect(heldOperationId).toBe(pending[0]!.command.operationId);
  /* And that id is answerable from the moment it is handed out, through both
     outcomes the reservation can reach. */
  expect(sendReceiptFor(registry.readOnlySnapshot(), heldOperationId!)).toMatchObject({
    state: "in-flight",
    resend: null,
  });
  registry.recordDeliveryOutcome(pending[0]!.id, "failed", "the recipient never came back");
  expect(sendReceiptFor(registry.readOnlySnapshot(), heldOperationId!)).toMatchObject({
    state: "failed",
    reason: "the recipient never came back",
    /* Settled by a path that proved nothing about whether the send executed, so
       the answer stays conservative. Only a record that positively says the
       send was fenced reads as `safe`. */
    duplicateRisk: true,
    resend: "verify-first",
  });
});

test("structured ownership recovery revokes startup-failure fallback authorization", async () => {
  let startupFailed = true;
  let snapshots = 0;
  const client = {
    readSession: sessionReader(async () => {
      snapshots += 1;
      if (snapshots === 1) return snapshot();
      throw new Error("runtime socket timed out after recovery");
    }),
  } as unknown as RuntimeHostClient;
  const dependencies = {
    enabled: () => true,
    client: () => client,
    startupFailed: () => startupFailed,
    startupRecovered: () => { startupFailed = false; },
  };

  expect(await enqueueStructuredMessage(
    { path: artifactPath, text: "observe recovery", hasImages: true },
    dependencies,
  )).toMatchObject({ ok: false, structured: true, status: 409 });
  expect(startupFailed).toBe(false);
  expect(await enqueueStructuredMessage(
    { path: artifactPath, text: "remain fenced", hasImages: false },
    dependencies,
  )).toMatchObject({ ok: false, structured: true, status: 503 });
});

test.each([false, true])("dead structured composer send is durable before recovery and delivers after claim (idle fence %s)", async idleFence => {
  const { registry, conversation } = registryWithConversation();
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  let recovered = false;
  let durableBeforeRecovery = false;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => recovered ? snapshot(conversation.id) : deadSnapshot),
    command: async (command: {
      kind: "send";
      operationId?: string;
      idempotencyKey: string;
      conversationId: string;
      text: string;
    }) => {
      commands.push(command);
      return {
        operationId: command.operationId ?? "recovered-send-one",
        replayed: false,
        receipt: {
          operationId: command.operationId ?? "recovered-send-one",
          idempotencyKey: command.idempotencyKey,
          conversationId: command.conversationId,
          kind: command.kind,
          status: recovered ? "queued" as const : "rejected" as const,
          reason: recovered ? null : "dead-host",
          queuePosition: recovered ? 1 : null,
          at: "2026-07-15T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    {
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId: "recovered-message-one",
      ...(idleFence ? { kind: "send" as const, policy: "idle-only" as const, turnId: null } : {}),
      text: "continue after host loss",
      hasImages: false,
    },
    {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      recover: async () => {
        durableBeforeRecovery = registry.pendingDeliveries(conversation.id).some((delivery) =>
          delivery.clientMessageId === "recovered-message-one"
            && delivery.text === "continue after host loss");
        recovered = true;
        return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
      },
      kick: () => {},
    } as never,
  );

  expect(durableBeforeRecovery).toBe(true);
  expect(recovered).toBe(true);
  expect(commands).toHaveLength(1);
  if (idleFence) expect(commands[0]).toMatchObject({ kind: "send", policy: "idle-only", turnId: null });
  expect(result).toMatchObject({
    ok: true,
    structured: true,
    target: null,
    spawned: true,
    outcome: "queued",
    receipt: { idempotencyKey: "recovered-message-one", status: "queued" },
  });
});

test.each([false, true])("a reclaimed conversation reserves before recovery and delivers once (idle fence %s)", async idleFence => {
  const { registry, conversation } = registryWithConversation();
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
      endpoint: "stdio:released",
      process: null,
      eventCursor: 11,
      protocolVersion: "v2",
      writerClaimEpoch: 8,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 8,
    claimOwner: "structured-host:stale-owner",
    pendingAction: null,
  });
  let recovered = false;
  let durableBeforeRecovery = false;
  let recoveryCalls = 0;
  let drainRequests = 0;
  const reclaimed = snapshot(conversation.id);
  if (idleFence) {
    reclaimed.sessions[0] = { ...reclaimed.sessions[0]!, host: "unhosted", hostKind: "unhosted", turn: "unknown" };
  } else reclaimed.sessions = [];
  const commands: Array<{ operationId: string; idempotencyKey: string; text: string }> = [];
  const client = {
    readSession: sessionReader(async () => recovered ? snapshot(conversation.id) : reclaimed),
    command: async (command: { operationId: string; idempotencyKey: string; text: string }) => {
      commands.push(command);
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
          queuePosition: null,
          at: "2026-08-30T10:00:00.000Z",
          revision: 1,
        },
      };
    },
    operationStatus: async (operationId: string) => ({
      operationId,
      replayed: false,
      receipt: {
        operationId,
        idempotencyKey: "reclaimed-host-message",
        conversationId: conversation.id,
        kind: "send" as const,
        status: "delivered" as const,
        queuePosition: null,
        at: "2026-08-30T10:00:01.000Z",
        revision: 2,
      },
    }),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "reclaimed-host-message",
    ...(idleFence ? { kind: "send" as const, policy: "idle-only" as const, turnId: null } : {}),
    text: "continue after the host was reclaimed",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async (_request, recoveryDependencies) => {
      recoveryCalls += 1;
      expect(recoveryDependencies?.requestDeliveryDrain).toBeUndefined();
      durableBeforeRecovery = registry.pendingDeliveries(conversation.id).some((delivery) =>
        delivery.clientMessageId === "reclaimed-host-message"
          && delivery.text === "continue after the host was reclaimed");
      recordStructuredOwner(registry, conversation);
      recovered = true;
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => { drainRequests += 1; },
  });

  expect(durableBeforeRecovery).toBe(true);
  expect(recoveryCalls).toBe(1);
  expect(drainRequests).toBe(1);
  expect(commands).toHaveLength(0);
  expect(result).toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
    spawned: true,
  });

  const reservation = registry.pendingDeliveries(conversation.id)
    .find((delivery) => delivery.clientMessageId === "reclaimed-host-message")!;
  const delivered = await deliverHeldStructuredMessage({
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: reservation.command.operationId,
    clientMessageId: "reclaimed-host-message",
    text: "continue after the host was reclaimed",
    command: reservation.command,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  });

  expect(delivered).toBe("delivered");
  expect(commands).toHaveLength(1);
  if (idleFence) expect(commands[0]).toMatchObject({ kind: "send", policy: "idle-only", turnId: null });
  expect(commands[0]).toMatchObject({
    operationId: reservation.command.operationId,
    idempotencyKey: "reclaimed-host-message",
    text: "continue after the host was reclaimed",
  });
});

test("a reclaimed admission survives the migration orphan sweep until recovery publishes its owner", async () => {
  const { registry, conversation } = registryWithConversation();
  let recovered = false;
  const duringRecovery: {
    state: HeldDelivery["state"] | null;
    intent: HeldDelivery["recoveryIntent"];
  } = { state: null, intent: null };
  const commands: string[] = [];
  const client = {
    readSession: sessionReader(async () => recovered
      ? snapshot(conversation.id)
      : { ...snapshot(conversation.id), sessions: [] }),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command.idempotencyKey);
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
          queuePosition: null,
          at: "2026-08-31T10:00:00.000Z",
          revision: 1,
        },
      };
    },
    operationStatus: async (operationId: string) => ({
      operationId,
      replayed: false,
      receipt: {
        operationId,
        idempotencyKey: "reclaimed-orphan-sweep",
        conversationId: conversation.id,
        kind: "send" as const,
        status: "delivered" as const,
        queuePosition: null,
        at: "2026-08-31T10:00:01.000Z",
        revision: 2,
      },
    }),
  } as unknown as RuntimeHostClient;
  const delivery = {
    async deliver({ delivery: held, path: heldPath, clientMessageId }: {
      delivery: HeldDelivery;
      path: string;
      clientMessageId: string;
    }) {
      return await deliverHeldStructuredMessage({
        conversationId: held.conversationId,
        runtimeConversationId: held.runtimeConversationId,
        path: heldPath,
        deliveryId: held.id,
        clientMessageId,
        text: held.text,
        command: held.command,
      }, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
        kick: () => {},
      }) ?? "delivery-uncertain";
    },
  };

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "reclaimed-orphan-sweep",
    text: "continue after recovery owns the conversation",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
    recover: async () => {
      const reconciling = new AgentRegistry(registry.filename);
      await reconcileMigrations({} as never, delivery, reconciling);
      duringRecovery.state = reconciling.pendingDeliveries(conversation.id)
        .find((candidate) => candidate.clientMessageId === "reclaimed-orphan-sweep")?.state ?? null;
      duringRecovery.intent = reconciling.pendingDeliveries(conversation.id)
        .find((candidate) => candidate.clientMessageId === "reclaimed-orphan-sweep")?.recoveryIntent ?? null;
      recordStructuredOwner(registry, conversation);
      recovered = true;
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "held", spawned: true });
  expect(duringRecovery.state).toBe("assigned");
  expect(duringRecovery.intent).toBe("reclaimed-host");
  expect(commands).toEqual([]);

  await reconcileMigrations({} as never, delivery, registry);

  expect(commands).toEqual(["reclaimed-orphan-sweep"]);
  expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
});

/* Recorded 2026-12-17: a seat send to a stage whose engine outlived a restart
   with a background task found the orphan in its three minute grace. Each
   drain pass claimed the send, recovery refused for the grace and the send went
   back to the queue: twelve passes in under two minutes spent the attempt limit
   and failed it as "delivery attempt limit reached" a minute before the orphan
   would have been stopped. */
test.each(["grace", "held stop", "other refusal"] as const)("a held send waiting for an orphaned host's %s keeps its attempts until the host can take it", async wait => {
  const { registry, conversation } = registryWithConversation();
  let recovered = false;
  const commands: string[] = [];
  const delivered = (operationId: string, idempotencyKey: string) => ({ operationId, replayed: false, receipt: {
    operationId, idempotencyKey, conversationId: conversation.id, kind: "send" as const, status: "delivered" as const,
    queuePosition: null, at: "2026-12-17T12:41:30.000Z", revision: 1 } });
  const client = {
    readSession: sessionReader(async () => recovered ? snapshot(conversation.id) : { ...snapshot(conversation.id), sessions: [] }),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command.idempotencyKey);
      return delivered(command.operationId, command.idempotencyKey);
    },
    operationStatus: async (operationId: string) => commands.length ? delivered(operationId, "seat-to-surviving-stage") : null,
  } as unknown as RuntimeHostClient;
  const { StructuredOrphanGraceError, StructuredOrphanStopRefusedError } = await import("./structuredRecovery");
  const refuse = () => {
    if (wait === "grace") throw new StructuredOrphanGraceError("the orphaned host still has in-flight work (background work (background task b1)); it is stopped at 2026-12-17T12:41:27.052Z unless it settles first");
    if (wait === "held stop") throw new StructuredOrphanStopRefusedError("a pending stop owns the row", Date.parse("2026-12-17T12:43:00.000Z"), true);
    throw new Error("the resume was refused");
  };
  const recover = async () => {
    if (!recovered) refuse();
    recordStructuredOwner(registry, conversation);
    return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
  };
  const port = {
    async deliver({ delivery: held, path: heldPath, clientMessageId }: { delivery: HeldDelivery; path: string; clientMessageId: string }) {
      return await deliverHeldStructuredMessage({ conversationId: held.conversationId, runtimeConversationId: held.runtimeConversationId,
        path: heldPath, deliveryId: held.id, clientMessageId, text: held.text, command: held.command },
      { enabled: () => true, client: () => client, registry: () => registry, kick: () => {}, recover }) ?? "delivery-uncertain";
    },
  };
  expect(await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "seat-to-surviving-stage", text: "finish the fix and call stage_report", hasImages: false },
  { enabled: () => true, client: () => client, registry: () => registry, requestMigrationTick: () => {}, recover, kick: () => {} }))
    .toMatchObject({ ok: true, outcome: "held" });
  const row = () => registry.pendingDeliveries(conversation.id).find(delivery => delivery.clientMessageId === "seat-to-surviving-stage")
    ?? Object.values(registry.snapshot().heldDeliveries).find(delivery => delivery.clientMessageId === "seat-to-surviving-stage")!;

  for (let pass = 1; pass <= 15; pass++) await reconcileMigrations({} as never, port, registry);
  if (wait === "other refusal") {
    // Any other pre-dispatch refusal keeps the bound it always had.
    expect(row()).toMatchObject({ state: "failed", attempts: 12, error: expect.stringContaining("attempt limit") });
    expect(commands).toEqual([]);
    return;
  }
  expect(row()).toMatchObject({ state: "assigned", attempts: 0,
    error: expect.stringContaining(wait === "grace" ? "orphaned host still has in-flight work" : "the send is held until") });
  expect(commands).toEqual([]);

  // The grace ends, the orphan is stopped and the conversation resumes.
  recovered = true;
  await reconcileMigrations({} as never, port, registry);
  await reconcileMigrations({} as never, port, registry);
  expect(commands).toEqual(["seat-to-surviving-stage"]);
  // At most the resume's own pass and the dispatch count, never the waits.
  expect(row()).toMatchObject({ state: "delivered" });
  expect(row().attempts).toBeLessThanOrEqual(2);
});

test("the migration orphan sweep still terminalizes upgrade-era residue without recovery intent", async () => {
  const { registry, conversation } = registryWithConversation();
  const orphan = registry.holdDelivery(
    conversation.id,
    "upgrade residue with no live admission",
    "upgrade-orphan-without-recovery",
  );
  let deliveryCalls = 0;

  expect(orphan).toMatchObject({
    state: "assigned",
    attempts: 0,
    recoveryIntent: null,
  });

  /* Residue of an upgrade was admitted before the serving process started; a
     reservation admitted since gets the reason settledStageSend.test.ts names. */
  await reconcileMigrations({} as never, {
    async deliver() {
      deliveryCalls += 1;
      return "delivered";
    },
  }, registry, { servingStartedAt: Date.parse(orphan.createdAt) + 60_000 });

  expect(deliveryCalls).toBe(0);
  expect(registry.snapshot().heldDeliveries[orphan.id]).toMatchObject({
    state: "failed",
    attempts: 0,
    generationId: null,
    recoveryIntent: null,
    error: expect.stringContaining("upgrade-era reservation has no durable owner evidence"),
  });
});

test("a durable dead host resumes even while the runtime still projects it as unhosted", async () => {
  const { registry, conversation } = registryWithConversation();
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: { pid: 4040, startIdentity: "departed-process" },
      eventCursor: 12,
      protocolVersion: "v2",
      writerClaimEpoch: 8,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 8,
    claimOwner: "structured-host:departed-owner",
    pendingAction: null,
  });
  const projected = snapshot(conversation.id);
  projected.sessions[0] = {
    ...projected.sessions[0]!,
    hostKind: "unhosted",
    host: "unhosted",
    provenance: "derived",
  };
  let recoveryCalls = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "durable-dead-runtime-unhosted",
    text: "resume from the durable conversation",
  }, {
    enabled: () => true,
    client: () => ({ readSession: sessionReader(async () => projected) } as unknown as RuntimeHostClient),
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  });

  expect(recoveryCalls).toBe(1);
  expect(result).toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
    spawned: true,
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "durable-dead-runtime-unhosted",
    text: "resume from the durable conversation",
    attempts: 0,
  }]);
});

test("a reclaimed send stays durably held while its accepted resume has no process", async () => {
  const { registry, conversation } = registryWithConversation();
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });
  let recoveryCalls = 0;
  let commands = 0;
  let drainRequests = 0;
  const client = {
    readSession: sessionReader(async () => ({ ...snapshot(conversation.id), sessions: [] })),
    command: async () => {
      commands += 1;
      throw new Error("delivery reached a host with no recorded process");
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "resume-publication-window",
    text: "wait for the claimed host, then continue",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
        clientMessageId: "resume-publication-window",
        text: "wait for the claimed host, then continue",
      }]);
      registry.upsert({
        key: { engine: conversation.engine, sessionId: generation.id },
        artifactPath: generation.path,
        cwd: generation.launchProfile.cwd,
        accountId: generation.accountId,
        launchProfile: generation.launchProfile,
        status: "starting",
        host: null,
        structuredHost: {
          kind: "codex-app-server",
          endpoint: "stdio:publishing",
          process: null,
          eventCursor: 0,
          protocolVersion: "v2",
          writerClaimEpoch: 5,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        },
        claimEpoch: 5,
        claimOwner: null,
        pendingAction: "resume",
      });
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => { drainRequests += 1; },
  });

  expect(recoveryCalls).toBe(1);
  expect(commands).toBe(0);
  expect(drainRequests).toBe(1);
  expect(result).toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
    spawned: true,
  });
  expect(registry.readOnlySnapshot().entries[`codex:${generation.id}`]).toMatchObject({
    status: "starting",
    pendingAction: "resume",
    structuredHost: { process: null },
  });
  const reservation = registry.pendingDeliveries(conversation.id)
    .find((delivery) => delivery.clientMessageId === "resume-publication-window")!;
  let duplicateRecoveries = 0;
  const drainOutcome = await deliverHeldStructuredMessage({
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: reservation.command.operationId,
    clientMessageId: "resume-publication-window",
    text: "wait for the claimed host, then continue",
    command: reservation.command,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      duplicateRecoveries += 1;
      throw new Error("a publishing resume was started again");
    },
  });
  expect(drainOutcome).toMatchObject({ outcome: "held", cause: "the durable host record is still publishing ownership" });
  expect(duplicateRecoveries).toBe(0);
});

test("delivery failures name reclaimed recovery separately from host synchronization", async () => {
  const missingSessions = {
    readSession: sessionReader(async () => ({ ...snapshot(), sessions: [] })),
  } as unknown as RuntimeHostClient;

  const reclaimedFixture = registryWithConversation();
  const reclaimedGeneration = reclaimedFixture.conversation.generations.at(-1)!;
  reclaimedFixture.registry.upsert({
    key: { engine: "codex", sessionId: reclaimedGeneration.id },
    artifactPath: reclaimedGeneration.path,
    cwd: reclaimedGeneration.launchProfile.cwd,
    accountId: reclaimedGeneration.accountId,
    launchProfile: reclaimedGeneration.launchProfile,
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  const reclaimed = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: reclaimedFixture.conversation.id,
    clientMessageId: "reclaimed-error",
    text: "continue after recovery",
  }, {
    enabled: () => true,
    client: () => missingSessions,
    registry: () => reclaimedFixture.registry,
    recover: async () => null,
  });
  expect(reclaimed).toMatchObject({
    ok: false,
    status: 503,
    error: "conversation host was reclaimed; automatic resume did not establish a deliverable host",
  });

  const synchronizingFixture = registryWithConversation();
  const synchronizingGeneration = synchronizingFixture.conversation.generations.at(-1)!;
  synchronizingFixture.registry.upsert({
    key: { engine: "codex", sessionId: synchronizingGeneration.id },
    artifactPath: synchronizingGeneration.path,
    cwd: synchronizingGeneration.launchProfile.cwd,
    accountId: synchronizingGeneration.accountId,
    launchProfile: synchronizingGeneration.launchProfile,
    status: "starting",
    host: null,
    structuredHost: null,
    claimEpoch: 2,
    claimOwner: null,
    pendingAction: "resume",
  });
  const synchronizing = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: synchronizingFixture.conversation.id,
    clientMessageId: "synchronizing-error",
    text: "wait for publication",
  }, {
    enabled: () => true,
    client: () => missingSessions,
    registry: () => synchronizingFixture.registry,
  });
  expect(synchronizing).toMatchObject({
    ok: false,
    status: 503,
    error: "conversation host ownership is synchronizing; no deliverable process is recorded yet",
  });
});

test("a dead structured host names reclamation when its recovery fails", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const projected = snapshot(conversation.id);
  projected.sessions[0] = {
    ...projected.sessions[0]!,
    host: "dead",
  };

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "dead-host-recovery-error",
    text: "continue after recovery",
  }, {
    enabled: () => true,
    client: () => ({ readSession: sessionReader(async () => projected) } as unknown as RuntimeHostClient),
    registry: () => registry,
    recover: async () => { throw new Error("recovery process failed to publish"); },
  });

  expect(result).toMatchObject({
    ok: true,
    outcome: "held",
    operationId: expect.any(String),
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    command: { operationId: expect.any(String) },
    clientMessageId: "dead-host-recovery-error",
    attempts: 0,
  }]);
});

test("reclaimed-host recovery never repeats an instruction whose delivery fate is unknown", async () => {
  const { registry, conversation } = registryWithConversation();
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: "codex", sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 4,
      protocolVersion: "v2",
      writerClaimEpoch: 6,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 6,
    claimOwner: "structured-host:stale-owner",
    pendingAction: null,
  });
  const reservation = registry.holdDelivery(
    conversation.id,
    "the instruction with an unknown fate",
    "unknown-fate-message",
  );
  registry.beginDeliveryAttempt(reservation.id, generation.id);
  let recoveryCalls = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "unknown-fate-message",
    text: "the instruction with an unknown fate",
  }, {
    enabled: () => true,
    client: () => ({
      readSession: sessionReader(async () => ({ ...snapshot(conversation.id), sessions: [] })),
      command: async () => { throw new Error("an uncertain instruction was repeated"); },
    } as unknown as RuntimeHostClient),
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      throw new Error("recovery must stay behind the uncertainty fence");
    },
  });

  expect(recoveryCalls).toBe(0);
  expect(result).toMatchObject({
    ok: false,
    status: 409,
    operationId: reservation.command.operationId,
    transportUncertain: true,
    error: "delivery started; recovery requires an explicit outcome",
  });
});

test("dead structured recovery stays behind an instruction whose delivery fate is unknown", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const generation = conversation.generations.at(-1)!;
  const reservation = registry.holdDelivery(
    conversation.id,
    "the instruction with an unknown structured fate",
    "unknown-structured-fate-message",
  );
  registry.beginDeliveryAttempt(reservation.id, generation.id);
  const projected = snapshot(conversation.id);
  projected.sessions[0] = {
    ...projected.sessions[0]!,
    host: "dead",
  };
  let recoveryCalls = 0;
  let commands = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "unknown-structured-fate-message",
    text: "the instruction with an unknown structured fate",
  }, {
    enabled: () => true,
    client: () => ({
      readSession: sessionReader(async () => projected),
      command: async () => {
        commands += 1;
        throw new Error("an uncertain instruction was repeated");
      },
    } as unknown as RuntimeHostClient),
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      throw new Error("recovery must stay behind the uncertainty fence");
    },
  });

  expect(recoveryCalls).toBe(0);
  expect(commands).toBe(0);
  expect(result).toMatchObject({
    ok: false,
    status: 409,
    operationId: reservation.command.operationId,
    transportUncertain: true,
    error: "delivery started; recovery requires an explicit outcome",
  });
});

test.each([["requested send", false], ["automatic continuation", true]] as const)("a completed pipeline-stage send replaces dead host ownership and reaches a fresh claim: %s", async (_name, automatic) => {
  const { registry, conversation } = registryWithConversation("pipeline-account");
  const generation = conversation.generations.at(-1)!;
  registry.reconcileConversations([{
    engine: "codex",
    path: generation.path,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    turn: { state: "terminal", source: "assistant", terminalAt: "2026-08-14T08:00:00.000Z" },
    observedAt: "2026-08-14T08:00:00.000Z",
  }]);
  const key = { engine: "codex" as const, sessionId: generation.id };
  // The stage's writer is gone too: recovery keeps the claim of any writer it
  // cannot prove dead, so the pid sits above every OS ceiling.
  const staleClaimOwner = `structured-host:${JSON.stringify({ pid: 2_000_000_001, startIdentity: "dead-stage-writer" })}`;
  registry.upsert({
    key,
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:dead-stage-host",
      process: { pid: 2_000_000_000, startIdentity: "dead-stage-host" },
      eventCursor: 12,
      protocolVersion: "v2",
      writerClaimEpoch: 7,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 7,
    claimOwner: staleClaimOwner,
    pendingAction: null,
  });
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = {
    ...deadSnapshot.sessions[0]!,
    sessionKey: key,
    host: "dead",
    turn: "unknown",
  };
  const hostedSnapshot = snapshot(conversation.id);
  hostedSnapshot.sessions[0] = { ...hostedSnapshot.sessions[0]!, sessionKey: key, writerClaim: "fresh-viewer-owner" };
  let currentSnapshot = deadSnapshot;
  let recoveryCalls = 0;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => currentSnapshot),
    command: async (command: {
      kind: "send";
      operationId?: string;
      idempotencyKey: string;
      conversationId: string;
    }) => {
      commands.push(command);
      return {
        operationId: command.operationId ?? "pipeline-stage-recovery-send",
        replayed: false,
        receipt: {
          operationId: command.operationId ?? "pipeline-stage-recovery-send",
          idempotencyKey: command.idempotencyKey,
          conversationId: command.conversationId,
          kind: command.kind,
          status: "queued" as const,
          queuePosition: 1,
          at: "2026-08-14T09:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: generation.path,
    conversationId: conversation.id,
    clientMessageId: "pipeline-stage-recovery-message",
    text: "continue after the completed stage host exited",
    hasImages: false,
  }, {
    ...(automatic ? { idleContinuationAllowed: () => true } : {}),
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    republish: async () => true,
    recover: async (request) => {
      recoveryCalls += 1;
      return recoverDeadStructuredConversation(request, {
        registry,
        client,
        transportAvailable: () => true,
        resolveAccount: () => ({
          engine: "codex",
          accountId: "pipeline-account",
          kind: "managed",
          home: path.join(sandbox, "pipeline-account"),
          transcriptRoot: sandbox,
          env: { NODE_ENV: "test" },
        }),
        spawn: async (input) => {
          const resumeEntry = registry.readOnlySnapshot().entries[`codex:${generation.id}`];
          if (resumeEntry?.structuredHost) {
            const adopted = registry.claimStructuredHost(key, {
              pid: process.pid,
              startIdentity: "fresh-viewer-owner",
            }, { allowUnhosted: true });
            if (!adopted?.claimOwner) throw new Error("structured resume host claim is unavailable");
          }
          const staged = registry.stageStructuredSpawn(input.receipt.launchId, {
            key,
            artifactPath: generation.path,
            cwd: generation.launchProfile.cwd,
            accountId: generation.accountId,
            launchProfile: generation.launchProfile,
            status: "unhosted",
            host: null,
            structuredHost: {
              kind: "codex-app-server",
              endpoint: "stdio:staged-successor",
              process: null,
              eventCursor: 12,
              protocolVersion: "v2",
              writerClaimEpoch: 0,
              activeTurnRef: null,
              pendingAttention: [],
              activeFlags: [],
            },
            claimEpoch: 0,
            claimOwner: null,
            pendingAction: "spawn",
          });
          if (staged.kind !== "settled") throw new Error("successor staging failed");
          const claimed = registry.claimStructuredHost(key, {
            pid: process.pid,
            startIdentity: "fresh-viewer-owner",
          }, { allowUnhosted: true });
          if (!claimed?.claimOwner || !claimed.structuredHost) {
            throw new Error("structured spawn host claim is unavailable");
          }
          registry.setStructuredHostClaimed(key, {
            ...claimed.structuredHost,
            endpoint: `stdio:${process.pid}`,
            process: { pid: process.pid, startIdentity: null },
            writerClaimEpoch: claimed.claimEpoch,
          }, "idle", claimed.claimOwner, claimed.claimEpoch);
          registry.finalizeStructuredSpawn(input.receipt.launchId);
          currentSnapshot = hostedSnapshot;
          return {
            ok: true,
            target: null,
            path: generation.path,
            launchId: input.receipt.launchId,
            conversationId: conversation.id,
            launched: true,
            retrySafe: false,
            initialMessage: "delivered" as const,
            state: "settled" as const,
          };
        },
      });
    },
    kick: () => {},
  });

  expect(result).toMatchObject({
    ok: true,
    structured: true,
    spawned: true,
    outcome: "queued",
  });
  expect(recoveryCalls).toBe(1);
  expect(commands).toHaveLength(1);
  expect(registry.readOnlySnapshot().entries[`codex:${generation.id}`]).toMatchObject({
    status: "idle",
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: "fresh-viewer-owner" })}`,
    structuredHost: { process: { pid: process.pid, startIdentity: null } },
  });
});

test("structured recovery failures remain admitted, avoid delivery, and allow a later retry", async () => {
  const { registry, conversation } = registryWithConversation();
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  let recoveryAttempts = 0;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => deadSnapshot),
    command: async (command: unknown) => {
      commands.push(command);
      return {
        operationId: "recovery-retry-message",
        replayed: false,
        receipt: {
          operationId: "recovery-retry-message",
          idempotencyKey: "recovery-retry-message",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "queued" as const,
          queuePosition: 1,
          at: "2026-07-15T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveryAttempts += 1;
      if (recoveryAttempts === 1) throw new Error("recovery spawn failed");
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  } as never;
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "recovery-retry-message",
    text: "retain this draft through recovery failure",
    hasImages: false,
  };

  await expect(enqueueStructuredMessage(request, dependencies)).resolves.toMatchObject({
    ok: true,
    structured: true,
    outcome: "held",
    operationId: expect.any(String),
  });
  expect(commands).toEqual([]);
  expect(registry.pendingDeliveries(conversation.id)).toHaveLength(1);
  expect(registry.pendingDeliveries(conversation.id)[0]).toMatchObject({
    clientMessageId: "recovery-retry-message",
    state: "assigned",
    text: "retain this draft through recovery failure",
  });

  await expect(enqueueStructuredMessage(request, dependencies)).resolves.toMatchObject({
    ok: true,
    structured: true,
    spawned: true,
    outcome: "queued",
  });
  expect(commands).toHaveLength(1);
  expect(Object.values(registry.snapshot().heldDeliveries)).toHaveLength(1);
});


test("structured message republishes an in-process host after runtime restart before recovery", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  const hostedSnapshot = snapshot(conversation.id);
  let currentSnapshot = deadSnapshot;
  let republishCalls = 0;
  let recoveryCalls = 0;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => currentSnapshot),
    command: async (command: unknown) => {
      commands.push(command);
      return {
        operationId: "runtime-restart-message",
        replayed: false,
        receipt: {
          operationId: "runtime-restart-message",
          idempotencyKey: "runtime-restart-message",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "queued" as const,
          queuePosition: 1,
          at: "2026-07-17T20:47:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "runtime-restart-message",
    text: "continue the same conversation",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    republish: async (key) => {
      republishCalls += 1;
      expect(key).toEqual({ engine: "codex", sessionId: conversation.generations.at(-1)!.id });
      currentSnapshot = hostedSnapshot;
      return true;
    },
    recover: async () => {
      recoveryCalls += 1;
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  });

  expect(result).toMatchObject({
    ok: true,
    structured: true,
    outcome: "queued",
    operationId: "runtime-restart-message",
  });
  expect(result).not.toHaveProperty("spawned");
  expect(republishCalls).toBe(1);
  expect(recoveryCalls).toBe(0);
  expect(commands).toHaveLength(1);
});

test("structured ownership stays fenced while its registry projection is missing", async () => {
  const client = {
    readSession: sessionReader(async () => snapshot()),
  } as unknown as RuntimeHostClient;
  const { registry } = registryWithConversation("missing-projection");

  const result = await enqueueStructuredMessage(
    { path: artifactPath, conversationId, text: "stay structured", hasImages: false },
    {
      enabled: () => true,
      client: () => client,
      registry: () => new AgentRegistry(path.join(path.dirname(registry.filename), "missing.json")),
    },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test("structured message routing fences an unhosted runtime projection", async () => {
  const unhostedSnapshot = snapshot();
  unhostedSnapshot.sessions[0] = { ...unhostedSnapshot.sessions[0]!, hostKind: "unhosted" };
  const client = { readSession: sessionReader(async () => unhostedSnapshot) } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", hasImages: false },
    { enabled: () => true, client: () => client },
  );

  expect(result).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 503 });
});

test("structured message routing returns the durable queued receipt immediately", async () => {
  const { registry, conversation } = registryWithConversation();
  let command: unknown;
  let kicked = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (value: unknown) => {
      command = value;
      return {
        operationId: "op-one",
        replayed: false,
        receipt: {
          operationId: "op-one",
          idempotencyKey: "message-one",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "queued" as const,
          queuePosition: 1,
          at: "2026-07-13T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "hello", clientMessageId: "message-one", hasImages: false },
    { enabled: () => true, client: () => client, registry: () => registry, kick: () => { kicked += 1; } },
  );

  expect(command).toMatchObject({
    conversationId: conversation.id,
    text: "hello",
    idempotencyKey: "message-one",
    policy: "interrupt-active",
  });
  expect(result).toMatchObject({ ok: true, structured: true, outcome: "queued", operationId: "op-one" });
  expect(kicked).toBe(1);
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "message-one",
    state: "delivery-uncertain",
  }]);
});

test("migration-held delivery settles through the runtime journal after EngineHost completion", async () => {
  const { conversation } = registryWithConversation();
  let command: unknown;
  let status = "queued" as "queued" | "delivered";
  const receipt = () => ({
    operationId: "held-delivery-one",
    idempotencyKey: "held-message-one",
    conversationId: conversation.id,
    kind: "send" as const,
    status,
    queuePosition: 1,
    at: "2026-07-13T00:00:00.000Z",
    revision: status === "queued" ? 1 : 2,
  });
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (value: unknown) => {
      command = value;
      return { operationId: "held-delivery-one", replayed: false, receipt: receipt() };
    },
    operationStatus: async () => ({ operationId: "held-delivery-one", replayed: true, receipt: receipt() }),
  } as unknown as RuntimeHostClient;

  const outcome = await deliverHeldStructuredMessage(
    {
      conversationId: conversation.id,
      path: artifactPath,
      deliveryId: "held-delivery-one",
      clientMessageId: "held-message-one",
      text: "after migration",
    },
    {
      enabled: () => true,
      client: () => client,
      kick: async () => { status = "delivered"; },
    },
  );

  expect(command).toMatchObject({
    kind: "send",
    operationId: "held-delivery-one",
    conversationId: conversation.id,
    idempotencyKey: "held-message-one",
    text: "after migration",
    policy: "interrupt-active",
  });
  expect(outcome).toBe("delivered");
});

/* The second read reaches no owner before any dispatch: the reservation goes
   back to the queue with that reason, bounded by the drain (#1974), rather
   than resting uncertain where nothing retries or settles it. */
test("held delivery stays fenced when persisted ownership is unavailable", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const request = {
    conversationId: "conversation_missing",
    path: artifactPath,
    deliveryId: "held-missing-owner",
    clientMessageId: "held-missing-owner-message",
    text: "continue through tmux",
  };
  const missingSessionClient = {
    readSession: sessionReader(async () => ({ ...snapshot(), sessions: [] })),
  } as unknown as RuntimeHostClient;

  expect(await deliverHeldStructuredMessage(request, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    startupFailed: () => true,
  })).toMatchObject({ outcome: "held", cause: expect.stringContaining("runtime host client is unavailable") });
  expect(await deliverHeldStructuredMessage(request, {
    enabled: () => true,
    client: () => missingSessionClient,
    registry: () => registry,
  })).toEqual({ outcome: "held", cause: "the durable registry has no current generation for this conversation", waitReason: "awaiting-host" });
});

test("held delivery fences a missing runtime client without startup failure evidence", async () => {
  expect(await deliverHeldStructuredMessage({
    conversationId,
    path: artifactPath,
    deliveryId: "held-missing-client",
    clientMessageId: "held-missing-client-message",
    text: "stay fenced",
  }, {
    enabled: () => true,
    client: () => null,
    startupFailed: () => false,
  })).toMatchObject({ outcome: "held", cause: expect.stringContaining("runtime host client is unavailable") });
});

test("held delivery keeps a persisted structured owner queued when no dispatch was possible", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);

  expect(await deliverHeldStructuredMessage({
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: "held-structured-startup-failure",
    clientMessageId: "held-structured-startup-failure-message",
    text: "remain structured through startup recovery",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    startupFailed: () => true,
  })).toMatchObject({ outcome: "held", cause: expect.stringContaining("structured runtime owner is synchronizing") });
});

test("an unsupported session read before dispatch retains the original held message and image for one later delivery", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const imageStore = new RuntimeImageStore(path.join(sandbox, "pre-dispatch-images"));
  const images = imageStore.putMany([{ base64: PNG_BASE64, mime: "image/png" }]);
  const held = registry.holdDelivery(conversation.id, "original message with image", "pre-dispatch-key", "runtime-images", images, null);
  let ready = false;
  const commands: unknown[] = [];
  const client = {
    readSession: sessionReader(async () => {
      if (!ready) throw new Error("runtime request method is unsupported");
      return snapshot(conversation.id, "codex", true);
    }),
    command: async (command: unknown) => { commands.push(command); return { operationId: held.command.operationId, receipt: { status: "delivered" } }; },
    operationStatus: async () => ({ operationId: held.command.operationId, receipt: { status: "delivered" } }),
  } as unknown as RuntimeHostClient;
  const drain = () => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, imageRefs: delivery.runtimeImages, command: delivery.command,
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: async () => {} }) ?? "delivery-uncertain",
  }, registry);
  await drain();
  expect(commands).toHaveLength(0);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "assigned", clientMessageId: held.clientMessageId, command: held.command,
    text: held.text, runtimeImages: images,
  });
  ready = true;
  await drain();
  await drain();
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ operationId: held.command.operationId, idempotencyKey: held.clientMessageId, text: held.text, images });
  expect(registry.snapshot().heldDeliveries[held.id]!.state).toBe("delivered");
  registry.close();
});

/* #1974 part 2, the issue's own acceptance: a readiness read that fails
   after the host was republished happens before anything is dispatched, so
   the drained message goes back to the queue, message and attachments intact,
   and is delivered once when readiness returns. It used to be recorded
   `delivery-uncertain`, which nothing ever retried or settled as unsent. */
test("a readiness read that fails after republication keeps the held message queued for one later delivery", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const imageStore = new RuntimeImageStore(path.join(sandbox, "republish-readiness-images"));
  const images = imageStore.putMany([{ base64: PNG_BASE64, mime: "image/png" }]);
  const held = registry.holdDelivery(conversation.id, "message across a republication", "republish-readiness-key", "runtime-images", images, null);
  let ready = false;
  let reads = 0;
  const commands: unknown[] = [];
  const dead = snapshot(conversation.id, "codex", true);
  dead.sessions[0] = { ...dead.sessions[0]!, host: "dead" };
  const client = {
    readSession: sessionReader(async () => {
      reads += 1;
      if (ready) return snapshot(conversation.id, "codex", true);
      /* The first read finds the host dead; the read after republication fails. */
      if (reads % 2 === 1) return dead;
      throw new Error("runtime host request timed out");
    }),
    command: async (command: unknown) => { commands.push(command); return { operationId: held.command.operationId, receipt: { status: "delivered" } }; },
    operationStatus: async () => ({ operationId: held.command.operationId, receipt: { status: "delivered" } }),
  } as unknown as RuntimeHostClient;
  const drain = () => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, imageRefs: delivery.runtimeImages, command: delivery.command,
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: async () => {}, republish: async () => true }) ?? "delivery-uncertain",
  }, registry);

  await drain();
  expect(commands).toHaveLength(0);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "assigned", clientMessageId: held.clientMessageId, command: held.command,
    text: held.text, runtimeImages: images,
  });
  ready = true;
  await drain();
  await drain();
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ operationId: held.command.operationId, idempotencyKey: held.clientMessageId, text: held.text, images });
  expect(registry.snapshot().heldDeliveries[held.id]!.state).toBe("delivered");
  registry.close();
});

/* #1866: a message to a reclaimed conversation whose resume keeps failing
   before dispatch stayed in flight for an hour. It now stays queued under its
   one operation id and, once it has waited out the settlement window, fails
   with the resume's own reason and the `lost` disposition: it never left, so
   it is safe to send again. */
test("a held message whose resume keeps failing stays queued, then fails with the resume's reason at the bound", async () => {
  const { registry, conversation } = registryWithConversation();
  const held = registry.holdDelivery(conversation.id, "message to a reclaimed agent", "reclaimed-resume-key");
  const commands: unknown[] = [];
  let resumes = 0;
  const client = {
    readSession: async () => null,
    command: async (command: unknown) => { commands.push(command); throw new Error("no command may be dispatched"); },
  } as unknown as RuntimeHostClient;
  const drainAt = (now: number) => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId, text: delivery.text, command: delivery.command,
    }, {
      enabled: () => true, client: () => client, registry: () => registry, kick: async () => {},
      recover: async () => { resumes += 1; throw new Error("host resume did not publish within 60 s: runtime host request timed out"); },
    }) ?? "delivery-uncertain",
  }, registry, { now: () => now });

  const acceptedAt = Date.parse(held.createdAt);
  await drainAt(acceptedAt + 60_000);
  await drainAt(acceptedAt + 5 * 60_000);
  expect(resumes).toBe(2);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "assigned", command: held.command, text: held.text });

  await drainAt(acceptedAt + 11 * 60_000);
  expect(commands).toHaveLength(0);
  const failed = registry.snapshot().heldDeliveries[held.id]!;
  expect(failed.state).toBe("failed");
  expect(failed.error).toContain("not delivered in 10 min");
  expect(failed.error).toContain("host resume did not publish within 60 s");
  expect(sendReceiptFor(registry.snapshot(), held.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false });
  registry.close();
});

test("a terminal resume failure fences its reservation before a competing resend can drain", async () => {
  const { registry, conversation } = registryWithConversation();
  const dead = snapshot(conversation.id);
  /* Missing runtime rows take the reclaimed helper directly; a dead row
     alone takes the separate refresh/recovery branch. */
  dead.sessions = [];
  let reads = 0;
  let recoveryClock = Date.now();
  const arrivals: string[] = [];
  const client = {
    readSession: sessionReader(async () => ++reads === 1 ? dead : snapshot(conversation.id)),
    command: async ({ operationId, text }: { operationId: string; text: string }) => {
      arrivals.push(text);
      return { operationId, receipt: { status: "delivered" } };
    },
    operationStatus: async (operationId: string) => ({ operationId, receipt: { status: "delivered" } }),
  } as unknown as RuntimeHostClient;
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => recoverDeadStructuredConversation(request, {
    ...dependencies,
    transportAvailable: () => true,
    resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "managed", home: sandbox, transcriptRoot: sandbox, env: { NODE_ENV: "test" } }),
    spawn: async (input) => ({
      ok: true, target: null, path: null, launchId: input.receipt.launchId, conversationId: input.receipt.conversationId,
      launched: true, retrySafe: false, initialMessage: "queued", state: "path-pending", transport: "structured",
    }),
    probeStagedLaunch: async (launchId, probed) => probed.readOnlySnapshot().receipts[launchId]!,
    failStagedLaunch: async (launchId, probed, _runtime, reason) => {
      probed.failSpawn(launchId, reason);
      return { claimed: true, receipt: probed.readOnlySnapshot().receipts[launchId] ?? null };
    },
    now: () => recoveryClock,
    sleep: async (ms) => { recoveryClock += ms; },
  });
  const failed = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "resume-timeout-original",
    text: "one user message",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover,
  });

  expect(failed).toMatchObject({ ok: false, outcome: "failed", code: "structured_revival_impossible", error: expect.stringContaining("host resume did not publish within 60 s") });
  const original = Object.values(registry.snapshot().heldDeliveries)
    .find((delivery) => delivery.clientMessageId === "resume-timeout-original")!;
  expect(original).toMatchObject({ state: "failed", text: "", error: expect.stringContaining("host resume did not publish within 60 s") });

  const competing = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "resume-timeout-new-key",
    text: "one user message",
    hasImages: false,
  }, { enabled: () => true, client: () => client, registry: () => registry, kick: () => {} });
  expect(competing).toMatchObject({ ok: true });
  await drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, imageRefs: delivery.runtimeImages, command: delivery.command,
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: async () => {} }) ?? "delivery-uncertain",
  }, registry);

  expect(arrivals).toEqual(["one user message"]);
  expect(Object.values(registry.snapshot().heldDeliveries)
    .filter((delivery) => delivery.clientMessageId === "resume-timeout-original")[0]).toMatchObject({ state: "failed" });
  registry.close();
});

test("a transient missing-session recovery keeps its original reservation pending", async () => {
  const { registry, conversation } = registryWithConversation();
  let kicks = 0;
  const client = {
    readSession: sessionReader(async () => ({ ...snapshot(conversation.id), sessions: [] })),
    command: async () => { throw new Error("a transient recovery must not dispatch"); },
  } as unknown as RuntimeHostClient;
  const pending = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "transient-resume-original",
    text: "one pending user message",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => { throw new Error("runtime host request timed out"); },
    kick: () => { kicks += 1; },
  });

  expect(pending).toMatchObject({ ok: true, outcome: "held", operationId: expect.any(String) });
  const original = Object.values(registry.snapshot().heldDeliveries)
    .find((delivery) => delivery.clientMessageId === "transient-resume-original")!;
  expect(original).toMatchObject({ state: "assigned", text: "one pending user message" });
  expect(pending).toMatchObject({ operationId: original.command.operationId });
  expect(kicks).toBe(1);
  registry.close();
});

test("persistent initial runtime-read failures retain payload and cause until bounded lost settlement", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const image: StructuredImageRef = { sha256: "d".repeat(64), mime: "image/png", bytes: 67 };
  const held = registry.holdDelivery(conversation.id, "read timeout with attachment", "initial-read-timeout", "runtime-images", [image]);
  const client = {
    readSession: sessionReader(async () => { throw new Error("runtime host request timed out"); }),
    command: async () => { throw new Error("pre-dispatch read failures must not dispatch"); },
  } as unknown as RuntimeHostClient;
  const drainAt = (now: number) => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, imageRefs: delivery.runtimeImages, command: delivery.command,
    }, { enabled: () => true, client: () => client, registry: () => registry }) ?? "delivery-uncertain",
  }, registry, { now: () => now });
  const acceptedAt = Date.parse(held.createdAt);

  await drainAt(acceptedAt + 60_000);
  await drainAt(acceptedAt + 5 * 60_000);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "assigned", clientMessageId: held.clientMessageId, command: held.command,
    text: held.text, runtimeImages: [image], error: expect.stringContaining("runtime host request timed out"),
  });
  await drainAt(acceptedAt + 11 * 60_000);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "failed", text: held.text, clientMessageId: held.clientMessageId,
    command: held.command, runtimeImages: [image], error: expect.stringContaining("runtime host request timed out"),
  });
  expect(sendReceiptFor(registry.snapshot(), held.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false });
  registry.close();
});

test("an absent runtime client and owner settles its assigned reservation with the cause", async () => {
  const { registry, conversation } = registryWithConversation();
  const held = registry.holdDelivery(conversation.id, "wait for missing owner", "missing-runtime-owner");
  const drainAt = (now: number) => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, command: delivery.command,
    }, { enabled: () => true, client: () => null, registry: () => registry }) ?? "delivery-uncertain",
  }, registry, { now: () => now });
  const acceptedAt = Date.parse(held.createdAt);

  await drainAt(acceptedAt + 60_000);
  await drainAt(acceptedAt + 11 * 60_000);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "failed", error: expect.stringContaining("runtime owner is unavailable"),
  });
  expect(sendReceiptFor(registry.snapshot(), held.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false });
  registry.close();
});

/* #2046: the first send to a reclaimed conversation raised a resume and then
   failed "did not publish its transcript" while that resume was still
   publishing; an identical resend seconds later found the host up. The send
   now waits for the resume it raised, through the production recovery path,
   and its one reservation is delivered once. Only the runtime spawn and its
   staged probe are fixtures: the resume comes back staged and publishes on
   the second probe. */
test("the first send to a reclaimed conversation waits for the resume it raised and is delivered once", async () => {
  const { registry, conversation } = registryWithConversation();
  let published = false;
  let probes = 0;
  const commands: { operationId: string }[] = [];
  const client = {
    readSession: sessionReader(async () => published ? snapshot(conversation.id) : { ...snapshot(), sessions: [] }),
    command: async (command: { operationId: string }) => {
      commands.push(command);
      return { operationId: command.operationId, receipt: { operationId: command.operationId, status: "delivered" } };
    },
    operationStatus: async (operationId: string) => ({ operationId, receipt: { operationId, status: "delivered" } }),
  } as unknown as RuntimeHostClient;
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => recoverDeadStructuredConversation(request, {
    ...dependencies,
    transportAvailable: () => true,
    resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "managed", home: sandbox, transcriptRoot: sandbox, env: { NODE_ENV: "test" } }),
    spawn: async (input) => ({
      ok: true, target: null, path: null, launchId: input.receipt.launchId, conversationId: input.receipt.conversationId,
      launched: true, retrySafe: false, initialMessage: "queued", state: "path-pending", transport: "structured",
    }),
    probeStagedLaunch: async (launchId, probed) => {
      probes += 1;
      const receipt = probed.readOnlySnapshot().receipts[launchId]!;
      if (probes < 2) return receipt;
      published = true;
      return { ...receipt, state: "completed", artifactPath };
    },
    sleep: async () => {},
  });

  const sent = await enqueueStructuredMessage({
    path: artifactPath, conversationId: conversation.id, clientMessageId: "first-send-after-resume", text: "the first send after a resume",
  }, { enabled: () => true, client: () => client, registry: () => registry, recover, kick: () => {}, requestMigrationTick: () => {} });

  expect(sent).toMatchObject({ ok: true, spawned: true, operationId: expect.any(String) });
  expect(probes).toBe(2);
  const reservation = Object.values(registry.snapshot().heldDeliveries).find((held) => held.clientMessageId === "first-send-after-resume")!;
  expect(reservation.state).toBe("assigned");
  await drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId, text: delivery.text, command: delivery.command,
    }, { enabled: () => true, client: () => client, registry: () => registry, kick: async () => {}, recover }) ?? "delivery-uncertain",
  }, registry);
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ operationId: reservation.command.operationId });
  expect(registry.snapshot().heldDeliveries[reservation.id]!.state).toBe("delivered");
  registry.close();
});

test("a failed session read while reconciling an uncertain send does not authorize another attempt", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const held = registry.holdDelivery(conversation.id, "possibly already sent", "uncertain-read-key");
  registry.beginDeliveryAttempt(held.id, conversation.generations.at(-1)!.id);
  const before = registry.snapshot().heldDeliveries[held.id];
  await drainHeldDeliveries(conversation.id, {
    deliver: async () => { throw new Error("uncertain sends must only be reconciled"); },
    reconcileUncertain: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path, deliveryId: delivery.id, clientMessageId, text: delivery.text,
      reconcileUncertain: true,
    }, {
      enabled: () => true, registry: () => registry,
      client: () => ({ readSession: async () => { throw new Error("runtime request method is unsupported"); },
        command: async () => { throw new Error("no command may be dispatched"); } }) as unknown as RuntimeHostClient,
    }) ?? "delivery-uncertain",
  }, registry);
  expect(registry.snapshot().heldDeliveries[held.id]).toEqual(before);
  registry.close();
});

test("a reconcile whose runtime read fails leaves the record a queue executor leads, and records the cause on its own unresolved admission", async () => {
  /* docs/design/delivery-progress-and-drain.md, P9 and A5. */
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let clock = Date.parse("2026-07-13T00:00:00.000Z");
  const progress = new DeliveryProgressStore(null, () => clock);
  const reconcile = (held: ReturnType<typeof registry.holdDelivery>) => deliverHeldStructuredMessage({
    conversationId: conversation.id, path: artifactPath, deliveryId: held.id, clientMessageId: held.clientMessageId!, text: held.text,
    command: held.command, reconcileUncertain: true,
  }, {
    enabled: () => true, registry: () => registry, progress,
    client: () => ({ readSession: async () => { throw new Error("runtime read failed once"); },
      command: async () => { throw new Error("no command may be dispatched"); } }) as unknown as RuntimeHostClient,
  });
  const led = registry.holdDelivery(conversation.id, "the queue is dispatching this", "led-by-queue");
  registry.beginDeliveryAttempt(led.id, conversation.generations.at(-1)!.id);
  progress.note(led.command.operationId, conversation.id, { waitReason: "dispatching", executorId: "queue-executor", nextWakeMs: 30_000, originalKey: "led-by-queue" });
  clock += 5_000;
  progress.stalled(led.command.operationId);
  const before = structuredClone(progress.get(led.command.operationId)!);
  clock += 5_000;
  await reconcile(led);
  expect(progress.get(led.command.operationId)).toEqual(before);

  const own = registry.holdDelivery(conversation.id, "the admission lost its acknowledgement", "own-admission");
  registry.beginDeliveryAttempt(own.id, conversation.generations.at(-1)!.id);
  progress.note(own.command.operationId, conversation.id, { waitReason: "evidence-unreadable", detail: "the runtime journal did not acknowledge the admission", originalKey: "own-admission" });
  await reconcile(own);
  expect(progress.get(own.command.operationId)).toMatchObject({ waitReason: "evidence-unreadable", detail: "the runtime journal could not be read: runtime read failed once", terminal: null });
  registry.close();
});

test("a held drain names the host's recovery on the send's record before awaiting it, stalls within the bound while it hangs, and a refused recovery leaves the reservation for the next pass untyped", async () => {
  /* docs/design/delivery-progress-and-drain.md, P9 and A5. */
  const { StructuredDeliveryQueue } = await import("./structuredDeliveryQueue");
  const { registry, conversation } = registryWithConversation();
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path, cwd: generation.launchProfile.cwd, accountId: generation.accountId,
    launchProfile: generation.launchProfile, status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 11, protocolVersion: "v2",
      writerClaimEpoch: 8, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 8, claimOwner: "structured-host:stale-owner", pendingAction: null,
  });
  const held = registry.holdDelivery(conversation.id, "deliver after the host recovers", "drain-recovery-key");
  registry.beginDeliveryAttempt(held.id, generation.id);
  const claimed = structuredClone(registry.snapshot().heldDeliveries[held.id]);
  const operationId = held.command.operationId;
  let clock = Date.parse("2026-07-13T00:00:00.000Z");
  const progress = new DeliveryProgressStore(null, () => clock);
  progress.note(operationId, conversation.id, { waitReason: "awaiting-host", originalKey: "drain-recovery-key" });
  let commands = 0;
  let refuse!: () => void;
  const draining = deliverHeldStructuredMessage({
    conversationId: conversation.id, path: artifactPath, deliveryId: held.id, clientMessageId: "drain-recovery-key", text: held.text, command: held.command,
  }, {
    enabled: () => true, registry: () => registry, progress, kick: () => {},
    client: () => ({ readSession: async () => null, command: async () => { commands += 1; throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
    recover: () => new Promise((resolve) => { refuse = () => resolve(null); }),
  });
  for (let attempt = 0; attempt < 200 && !refuse; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(typeof refuse).toBe("function");
  clock += 10_001;
  const queue = new StructuredDeliveryQueue({ effects: async () => [], transition: async () => {}, status: async () => null, progress },
    () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
  await queue.tick();
  const recovering = progress.get(operationId)!;
  expect(recovering).toMatchObject({ waitReason: "recovering-host", originalKey: "drain-recovery-key", terminal: null });
  expect(typeof recovering.stalledSince).toBe("string");
  refuse();
  const outcome = await draining;
  expect(outcome).toMatchObject({ outcome: "held" });
  expect(progress.get(operationId)).toMatchObject({ waitReason: "awaiting-host", terminal: null });
  /* The claim the drain made is left for the coordinator to requeue. */
  expect(registry.snapshot().heldDeliveries[held.id]).toEqual(claimed);
  expect(commands).toBe(0);
  registry.close();
});

test("an injection a switch overtook between preflight and its reservation is recorded before its ending waits for the lock, and ends failed or stays held without claiming acceptance, never typed", async () => {
  /* docs/design/delivery-progress-and-drain.md, P1/P5, A1, Note 2. */
  const { sqliteRegistryFixture, registryLockHolder } = await import("@/lib/agent/registryLockHolderFixture");
  const overtaken = async (lockHeldMs: number, afterwards?: (context: { registry: AgentRegistry; conversationId: Parameters<AgentRegistry["rollbackConversationMigration"]>[0]; replay: (text?: string) => ReturnType<typeof enqueueStructuredMessage> }) => Promise<void>) => {
    const made = sqliteRegistryFixture("llv-inject-switch-race", { sqliteWriterDeadlineMs: 150 });
    const holder = registryLockHolder(made.sqliteFilename);
    const registry = made.registry;
    try {
      registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "default",
        launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }), turn: { state: "idle", source: "empty", terminalAt: null },
        observedAt: "2026-07-13T00:00:00.000Z" }]);
      const conversation = registry.conversationForPath(artifactPath)!;
      recordStructuredOwner(registry, conversation);
      const progress = new DeliveryProgressStore(null);
      let commands = 0;
      const originalHold = registry.accountMutationWrite.bind(registry);
      registry.accountMutationWrite = (async (...args: Parameters<AgentRegistry["accountMutationWrite"]>) => {
        /* The switch lands between the preflight and the reservation. */
        registry.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "inject-race",
          expectedRevision: registry.engineRouting("codex").revision });
        const held = await originalHold(...args);
        if (lockHeldMs > 0) await holder.hold(lockHeldMs);
        return held;
      }) as AgentRegistry["accountMutationWrite"];
      let duringEnding: ReturnType<DeliveryProgressStore["get"]> | undefined;
      const originalWrite = registry.deliveryWrite.bind(registry);
      registry.deliveryWrite = ((correlation: { label: string; operationId?: string | null }, write: () => unknown, correlate?: never) => {
        if (correlation.label === "delivery.terminalize" && correlation.operationId) duringEnding = progress.get(correlation.operationId);
        return originalWrite(correlation, write as never, correlate);
      }) as AgentRegistry["deliveryWrite"];
      const send = (text = "context the switch overtook") => enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, clientMessageId: "overtaken-injection",
        kind: "inject", turnId: null, text }, {
        enabled: () => true, registry: () => registry, progress, kick: () => {}, requestMigrationTick: () => {},
        client: () => ({ readSession: sessionReader(async () => {
          const state = snapshot(conversation.id);
          state.sessions[0]!.capabilities.inject = true;
          return state;
        }),
          command: async () => { commands += 1; throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
      } as never);
      const result = await send();
      const operationId = (result as { operationId: string }).operationId;
      const observed = { result, duringEnding, after: progress.get(operationId), operationId,
        reservation: Object.values(registry.snapshot().heldDeliveries).find((delivery) => delivery.clientMessageId === "overtaken-injection") };
      if (afterwards) {
        await holder.release();
        await afterwards({ registry, conversationId: conversation.id, replay: send });
      }
      return { ...observed, commands };
    } finally {
      await holder.close();
      registry.close();
      made.cleanup();
    }
  };

  /* An injection is never reported accepted without the writer's
     acknowledgement (#4889). While its refusal cannot be written the sender
     gets an unconfirmed answer that names the operation to read, and no claim
     that nothing was reserved. */
  const refused = await overtaken(600, async ({ registry, conversationId: id, replay }) => {
    const original = Object.values(registry.snapshot().heldDeliveries)[0]!;
    const { operationId } = original.command;
    expect(sendReceiptFor(registry.snapshot(), operationId)).toMatchObject({ state: "in-flight", kind: "inject", reason: "switching-accounts" });
    /* A resend under the same key names the standing operation. */
    const again = await replay();
    expect(again).toMatchObject({ ok: false, status: 503, operationId, transportUncertain: true });
    expect(again).not.toHaveProperty("admission");
    /* A rolled-back switch returns the one reservation to its own thread. */
    registry.rollbackConversationMigration(id);
    expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{ id: original.id, state: "assigned",
      generationId: registry.conversation(id)!.generations.at(-1)!.id, command: { operationId, kind: "inject" } }]);
  });
  expect(refused.result).toMatchObject({ ok: false, outcome: "failed", status: 503, operationId: refused.operationId, transportUncertain: true });
  expect(refused.result).not.toHaveProperty("admission");
  expect(refused.duringEnding).toMatchObject({ operationId: refused.operationId, waitReason: "switching-accounts", originalKey: "overtaken-injection", terminal: null });
  expect(refused.after).toMatchObject({ waitReason: "switching-accounts", terminal: null });
  expect(refused.reservation).toMatchObject({ state: "held" });
  expect(refused.commands).toBe(0);

  const ended = await overtaken(0, async ({ registry, replay }) => {
    const before = Object.values(registry.snapshot().heldDeliveries);
    expect(before).toMatchObject([{ state: "failed" }]);
    const { operationId } = before[0]!.command;
    expect(sendReceiptFor(registry.snapshot(), operationId)).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
    /* The switch is still pending, and the recorded failure is the answer. */
    const again = await replay();
    expect(again).toMatchObject({ ok: false, outcome: "failed", status: 409, operationId, error: before[0]!.error! });
    expect(again).not.toHaveProperty("transportUncertain");
    expect(again).not.toHaveProperty("admission");
    /* New text under the failed key was never reserved. */
    const changed = await replay("different context under the failed key");
    expect(changed).toMatchObject({ ok: false, outcome: "failed", status: 409, admission: "refused" });
    expect(changed).not.toHaveProperty("operationId");
    expect(changed).not.toHaveProperty("transportUncertain");
    expect(Object.values(registry.snapshot().heldDeliveries)).toEqual(before);
  });
  expect(ended.result).toMatchObject({ ok: false, outcome: "failed", status: 409 });
  expect(ended.duringEnding).toMatchObject({ operationId: ended.operationId, waitReason: "switching-accounts", terminal: null });
  expect(ended.after).toMatchObject({ terminal: { state: "failed" } });
  expect(ended.commands).toBe(0);
});

test.each([
  ["delivered", "settled during the resend"],
  ["delivered", "compacted to its owner"],
  ["failed", "settled during the resend"],
] as const)("an injection resent during an account switch answers its %s ending when the reservation was %s", async (state, record) => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const text = "context already handed over";
  const digest = structuredContentDigest({ text, images: [] });
  const original = registry.holdDelivery(conversation.id, text, "settled-injection", "text", [], digest, { kind: "inject" });
  registry.beginDeliveryAttempt(original.id, conversation.generations.at(-1)!.id);
  const settle = () => registry.recordDeliveryOutcome(original.id, state, state === "failed" ? "the writer refused the context" : undefined);
  if (record === "compacted to its owner") {
    settle();
    for (let index = 0; index < 100; index += 1) {
      const newer = registry.holdDelivery(conversation.id, `newer ${index}`, `newer-${index}`);
      registry.beginDeliveryAttempt(newer.id, conversation.generations.at(-1)!.id);
      registry.recordDeliveryOutcome(newer.id, "delivered");
    }
    expect(registry.snapshot().heldDeliveries[original.id]).toBeUndefined();
  }
  registry.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "settled-injection-switch",
    expectedRevision: registry.engineRouting("codex").revision });
  const originalWrite = registry.deliveryWrite.bind(registry);
  let settledDuringResend = false;
  registry.deliveryWrite = ((correlation: { label: string }, write: () => unknown, correlate?: never) => {
    if (correlation.label === "migration.reseat-request" && record === "settled during the resend") {
      settle();
      settledDuringResend = true;
    }
    return originalWrite(correlation, write as never, correlate);
  }) as AgentRegistry["deliveryWrite"];
  let commands = 0;
  try {
    const again = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: "settled-injection", kind: "inject", text }, {
      enabled: () => true, registry: () => registry, progress: new DeliveryProgressStore(null), kick: () => {}, requestMigrationTick: () => {},
      client: () => ({ readSession: sessionReader(async () => snapshot(conversation.id)),
        command: async () => { commands += 1; throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
    } as never);
    expect(settledDuringResend).toBe(record === "settled during the resend");
    expect(again).toMatchObject(state === "delivered"
      ? { ok: true, outcome: "delivered", operationId: original.command.operationId }
      : { ok: false, outcome: "failed", status: 409, operationId: original.command.operationId, error: "the writer refused the context" });
    expect(again).not.toHaveProperty("transportUncertain");
    expect(commands).toBe(0);
    expect(Object.values(registry.snapshot().heldDeliveries).filter(row => row.clientMessageId === "settled-injection"))
      .toHaveLength(record === "compacted to its owner" ? 0 : 1);
  } finally {
    registry.close();
  }
});

test("a targeted message resent after its turn moved names the standing operation, and a new one is refused", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const text = "words already on their way";
  const original = registry.holdDelivery(conversation.id, text, "targeted-send", "text", [], structuredContentDigest({ text, images: [] }),
    { kind: "send", policy: "idle-only", turnId: null });
  registry.beginDeliveryAttempt(original.id, conversation.generations.at(-1)!.id);
  const running = snapshot(conversation.id);
  running.sessions[0]!.turn = "running";
  running.sessions[0]!.activeTurnId = "turn-next";
  let commands = 0;
  const send = (clientMessageId: string) => enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId, kind: "send", policy: "idle-only", turnId: null, text }, {
    enabled: () => true, registry: () => registry, progress: new DeliveryProgressStore(null), kick: () => {}, requestMigrationTick: () => {},
    client: () => ({ readSession: sessionReader(async () => running),
      command: async () => { commands += 1; throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
  } as never);
  try {
    expect(await send("targeted-send")).toMatchObject({ ok: false, status: 503, operationId: original.command.operationId, transportUncertain: true });
    const fresh = await send("another-send");
    expect(fresh).toMatchObject({ ok: false, status: 409, error: "stale-turn" });
    expect(fresh).not.toHaveProperty("operationId");
    expect(commands).toBe(0);
    expect(Object.keys(registry.snapshot().heldDeliveries)).toEqual([original.id]);
  } finally {
    registry.close();
  }
});

const lostHosts = {
  "the session is gone": () => ({ readSession: sessionReader(async () => ({ ...snapshot(conversationId), sessions: [] })) }),
  "the session cannot be read": () => ({ readSession: sessionReader(async () => { throw new Error("runtime socket timed out"); }) }),
  "the runtime host is unreachable": () => null,
} as const;
test.each(Object.keys(lostHosts).flatMap(host => ([
  { kind: "send", policy: "idle-only", turnId: null },
  { kind: "send", policy: "steer-if-active", turnId: "turn-chosen" },
  { kind: "inject", turnId: "turn-chosen" },
] as const).flatMap(command => (["pending", "delivered", "failed"] as const).map(state => [host as keyof typeof lostHosts, command, state] as const))))(
  "when %s, a resend of %j whose original is %s names that original and sends nothing", async (host, command, state) => {
    const { registry, conversation } = registryWithConversation();
    recordStructuredOwner(registry, conversation);
    const text = "words already handed over";
    const target = { ...command, origin: { kind: "operator" as const } };
    const original = registry.holdDelivery(conversation.id, text, "kept-key", "text", [], structuredContentDigest({ text, images: [] }), target);
    registry.beginDeliveryAttempt(original.id, conversation.generations.at(-1)!.id);
    if (state !== "pending") registry.recordDeliveryOutcome(original.id, state, state === "failed" ? "the writer refused it" : undefined);
    let commands = 0;
    const send = (clientMessageId: string, words = text) => enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId, ...target, text: words }, {
      enabled: () => true, registry: () => registry, progress: null, kick: () => {}, requestMigrationTick: () => {},
      client: () => { const client = lostHosts[host](); return client && { ...client,
        command: async () => { commands += 1; throw new Error("nothing may be commanded"); } } as unknown as RuntimeHostClient; },
    });
    try {
      const again = await send("kept-key");
      expect(again).toMatchObject({ operationId: original.command.operationId, ...(state === "delivered" ? { ok: true, outcome: "delivered" }
        : state === "failed" ? { ok: false, status: 409, error: "the writer refused it" }
          : { ok: false, status: 503, transportUncertain: true }) });
      expect(again).not.toHaveProperty("admission");
      expect(await send("kept-key", "other words")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("already reserved") });
      const fresh = await send("new-key");
      expect(fresh).toMatchObject({ ok: false, admission: "refused" });
      expect(fresh).not.toHaveProperty("operationId");
      expect(commands).toBe(0);
      expect(Object.keys(registry.snapshot().heldDeliveries)).toEqual([original.id]);
    } finally {
      registry.close();
    }
  });

test("held delivery stays uncertain during a transient structured snapshot failure", async () => {
  const client = {
    readSession: sessionReader(async () => { throw new Error("runtime socket timed out"); }),
  } as unknown as RuntimeHostClient;

  expect(await deliverHeldStructuredMessage({
    conversationId,
    path: artifactPath,
    deliveryId: "held-transient-snapshot",
    clientMessageId: "held-transient-snapshot-message",
    text: "stay fenced",
  }, {
    enabled: () => true,
    client: () => client,
    startupFailed: () => false,
  })).toMatchObject({ outcome: "held", cause: expect.stringContaining("runtime socket timed out") });
});

test("structured message routing holds composer delivery when migration owns the fence", async () => {
  const { registry, conversation } = registryWithConversation("managed");
  registry.commitMigrationIntent({
    engine: "codex",
    targetId: "default",
    origin: "manual",
    requestId: "structured-migration",
    expectedRevision: registry.engineRouting("codex").revision,
    scope: "all",
  });
  registry.requestConversationMigrationToActiveAccount(conversation.id);
  let commands = 0;
  let migrationTicks = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async () => {
      commands += 1;
      throw new Error("the predecessor host received a fenced message");
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage(
    { path: artifactPath, text: "after migration", clientMessageId: "migration-message", hasImages: false },
    {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      requestMigrationTick: () => { migrationTicks += 1; },
    },
  );

  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect(commands).toBe(0);
  expect(migrationTicks).toBe(1);
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    state: "held",
    clientMessageId: "migration-message",
    text: "after migration",
  }]);
});

test("a dead conversation's terminal failed reservation cannot refuse the operator's new message", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  /* The stale generation's delivery went terminal failed while the host was
     gone (the production defect kept this record owning the key forever). */
  const stale = registry.holdDelivery(conversation.id, "the message the dead host never received", "reused-client-key");
  registry.beginDeliveryAttempt(stale.id, conversation.generations.at(-1)!.id);
  registry.recordDeliveryOutcome(stale.id, "failed", "structured host delivery failed");

  const deliveredTexts: string[] = [];
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (value: { operationId: string; idempotencyKey: string; text: string }) => {
      deliveredTexts.push(value.text);
      return {
        operationId: value.operationId,
        replayed: false,
        receipt: {
          operationId: value.operationId,
          idempotencyKey: value.idempotencyKey,
          conversationId: conversation.id,
          kind: "send",
          status: "delivered",
          text: value.text,
          at: "2026-07-30T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  /* The composer re-stamped the stale key onto a genuinely NEW message (its
     record of the failed generation is gone). Admission supersedes the stale
     terminal reservation and delivers exactly once. */
  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "reused-client-key",
    text: "continue: pick the task back up",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
  expect(deliveredTexts).toEqual(["continue: pick the task back up"]);
  /* The stale record stays terminal for audit; the key now belongs to the
     delivered message, whose exact replay dedupes instead of re-sending. */
  expect(registry.snapshot().heldDeliveries[stale.id]).toMatchObject({ state: "failed", clientMessageId: null });
  const replay = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "reused-client-key",
    text: "continue: pick the task back up",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  });
  expect(replay).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
  /* Exactly once: the replay answered from the reservation, not the host. */
  expect(deliveredTexts).toEqual(["continue: pick the task back up"]);
});

test("a post-admission settlement failure preserves the accepted receipt as delivery uncertainty", async () => {
  const { registry, conversation } = registryWithConversation();
  const originalRecordDeliveryOutcome = registry.recordDeliveryOutcome.bind(registry);
  registry.recordDeliveryOutcome = ((...args: Parameters<AgentRegistry["recordDeliveryOutcome"]>) => {
    originalRecordDeliveryOutcome(...args);
    throw new Error("injected registry settlement failure");
  }) as AgentRegistry["recordDeliveryOutcome"];
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commands += 1;
      return {
        operationId: command.operationId!,
        replayed: false,
        receipt: {
          operationId: command.operationId!,
          idempotencyKey: command.idempotencyKey,
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
          at: "2026-08-06T12:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as RuntimeHostClient;
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "post-admission-settlement",
    text: "deliver once through settlement failure",
  };
  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  };

  const uncertain = await enqueueStructuredMessage(request, dependencies);

  expect(uncertain).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    transportUncertain: true,
    operationId: expect.any(String),
    receipt: { status: "delivered", idempotencyKey: request.clientMessageId },
  });
  expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({
    ok: true,
    structured: true,
    outcome: "delivered",
  });
  expect(commands).toBe(1);
});

test("a runtime throw before any command result still answers with the claimed operation, uncertain, and a replay keeps it", async () => {
  const { registry, conversation } = registryWithConversation();
  const commanded: string[] = [];
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commanded.push(command.operationId!);
      throw new Error("runtime host socket closed before it answered");
    },
  } as unknown as RuntimeHostClient;
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "thrown-before-result",
    text: "the instruction whose command never answered",
  };
  const dependencies = { enabled: () => true, client: () => client, registry: () => registry, kick: () => {} };

  const thrown = await enqueueStructuredMessage(request, dependencies);

  const reservation = Object.values(registry.snapshot().heldDeliveries)
    .find((delivery) => delivery.clientMessageId === request.clientMessageId)!;
  expect(reservation.state).toBe("delivery-uncertain");
  expect(thrown).toMatchObject({
    ok: false,
    structured: true,
    outcome: "failed",
    operationId: reservation.command.operationId,
    transportUncertain: true,
    error: "runtime host socket closed before it answered",
  });
  /* The same send asked again is the same accepted operation: the retry
     reaches the journal under the operation it already owns, which dedupes it,
     and never under a new one. */
  expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({
    ok: false,
    operationId: reservation.command.operationId,
    transportUncertain: true,
  });
  expect(commanded).toEqual([reservation.command.operationId, reservation.command.operationId]);
});

test("a runtime-synchronization hold persists the admission origin, and a replay without it stays compatible", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const dependencies = {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
    startupFailed: () => false,
  };

  const held = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "held-origin-message",
    text: "relay held across the synchronization window",
    hasImages: false,
    origin: { kind: "agent", role: "orchestrator" },
  }, dependencies);

  expect(held).toMatchObject({ ok: true, structured: true, outcome: "held" });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "held-origin-message",
    command: { origin: { kind: "agent", role: "orchestrator" } },
  }]);

  /* The origin is excluded from the request digest: the same logical message
     replayed without the stamp answers from the reservation, never a 409. */
  expect(await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "held-origin-message",
    text: "relay held across the synchronization window",
    hasImages: false,
  }, dependencies)).toMatchObject({ ok: true, structured: true, outcome: "held" });
  expect(registry.pendingDeliveries(conversation.id)).toHaveLength(1);
});

for (const engine of ["claude", "codex"] as const) {
  test(`a migration-held delivery replays its persisted origin into the host command — ${engine}`, async () => {
    const { conversation } = registryWithConversation("default", engine);
    const origin = engine === "claude"
      ? { kind: "operator" as const }
      : { kind: "agent" as const, role: "reviewer" };
    let command: unknown;
    const receipt = () => ({
      operationId: "held-origin-replay",
      idempotencyKey: "held-origin-replay-message",
      conversationId: conversation.id,
      kind: "send" as const,
      status: "delivered" as const,
      queuePosition: 1,
      at: "2026-07-13T00:00:00.000Z",
      revision: 2,
    });
    const client = {
      readSession: sessionReader(async () => snapshot(conversation.id, engine)),
      command: async (value: unknown) => {
        command = value;
        return { operationId: "held-origin-replay", replayed: false, receipt: receipt() };
      },
      operationStatus: async () => ({ operationId: "held-origin-replay", replayed: true, receipt: receipt() }),
    } as unknown as RuntimeHostClient;

    const outcome = await deliverHeldStructuredMessage({
      conversationId: conversation.id,
      path: artifactPath,
      deliveryId: "held-origin-replay",
      clientMessageId: "held-origin-replay-message",
      text: "after the migration window",
      command: {
        operationId: "held-origin-replay",
        kind: "send",
        policy: "interrupt-active",
        origin,
      },
    }, {
      enabled: () => true,
      client: () => client,
      kick: async () => {},
    });

    expect(outcome).toBe("delivered");
    expect(command).toMatchObject({
      kind: "send",
      operationId: "held-origin-replay",
      text: "after the migration window",
      origin,
    });
  });
}

/**
 * THE WHOLE MESSAGE SURVIVES A FAILED RESUME — text and photo, under one key.
 *
 * The dead-host composer offers images now, so the send path has to be able to
 * hold them. It could not: the pre-recovery reservation required `!wantsImages`,
 * so a message with a photo reached the resume with nothing durable behind it.
 * A resume that then failed answered 503 with no operation id, and the queue
 * had nothing to retry with — the operator's photo existed only in a browser
 * tab.
 *
 * Every clause of the contract is asserted here against ONE message: the whole
 * payload is durable before recovery is attempted, the failure names the
 * operation so the browser can follow it, the key and the image bytes read back
 * identically from a registry opened again from disk (the reload), and the
 * later drain delivers it exactly once.
 */
test("a dead-host send of text AND an image is durable before a failing resume, survives reload, and delivers once", async () => {
  const registryFile = path.join(sandbox, `registry-${registryNumber += 1}.json`);
  const registry = new AgentRegistry(registryFile);
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T00:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const imageRef: StructuredImageRef = { sha256: "d".repeat(64), mime: "image/png", bytes: 67 };
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };

  let stores = 0;
  let reservedBeforeRecovery: HeldDelivery | undefined;
  let hosted = false;
  const commands: { idempotencyKey: string; images?: readonly StructuredImageRef[] }[] = [];
  const client = {
    readSession: sessionReader(async () => (hosted ? snapshot(conversation.id) : deadSnapshot)),
    command: async (command: { operationId: string; idempotencyKey: string; conversationId: string; kind: string; images?: StructuredImageRef[] }) => {
      commands.push({ idempotencyKey: command.idempotencyKey, images: command.images });
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: command.conversationId,
          kind: command.kind,
          status: "delivered" as const,
          text: "look at this",
          imageCount: 1,
          queuePosition: null,
          at: "2026-07-17T00:00:00.000Z",
          revision: 1,
        },
      };
    },
    operationStatus: async (operationId: string) => ({
      operationId,
      replayed: false,
      receipt: {
        operationId,
        idempotencyKey: "dead-host-whole-message",
        conversationId: conversation.id,
        kind: "send" as const,
        status: "delivered" as const,
        queuePosition: null,
        at: "2026-07-17T00:00:01.000Z",
        revision: 2,
      },
    }),
  } as unknown as RuntimeHostClient;

  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    storeImages: () => { stores += 1; return [imageRef]; },
    previewImageRefs: () => [imageRef],
    kick: () => {},
  };

  // ── The resume fails before the host ever starts ──────────────────────────
  const refused = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "dead-host-whole-message",
    text: "look at this",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    ...dependencies,
    recover: async () => {
      reservedBeforeRecovery = registry.pendingDeliveries(conversation.id)
        .find((delivery) => delivery.clientMessageId === "dead-host-whole-message");
      throw new Error("account lock is busy");
    },
  } as never);

  // The whole payload was durable BEFORE the resume was attempted.
  expect(reservedBeforeRecovery).toBeDefined();
  expect(reservedBeforeRecovery).toMatchObject({
    clientMessageId: "dead-host-whole-message",
    text: "look at this",
    payloadKind: "runtime-images",
  });
  expect(reservedBeforeRecovery!.runtimeImages).toEqual([imageRef]);
  expect(stores).toBe(1);
  // The pending response names the operation so the browser can track the
  // durable reservation while the host becomes available.
  expect(refused).toMatchObject({ ok: true, outcome: "held" });
  expect((refused as { operationId?: string }).operationId)
    .toBe(reservedBeforeRecovery!.command.operationId);
  expect(commands).toHaveLength(0);

  // ── Reload: a registry opened again from disk holds the same key and bytes ─
  const reopened = new AgentRegistry(registryFile);
  const afterReload = reopened.pendingDeliveries(conversation.id)
    .find((delivery) => delivery.clientMessageId === "dead-host-whole-message")!;
  expect(afterReload.text).toBe("look at this");
  expect(afterReload.runtimeImages).toEqual([imageRef]);
  expect(afterReload.command.operationId).toBe(reservedBeforeRecovery!.command.operationId);

  // ── Backoff: the same key is retried automatically, and this time it lands ─
  hosted = true;
  recordStructuredOwner(registry, conversation);
  const delivered = await deliverHeldStructuredMessage({
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: afterReload.command.operationId,
    clientMessageId: "dead-host-whole-message",
    text: "look at this",
    imageRefs: afterReload.runtimeImages,
    command: afterReload.command,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
  } as never);

  expect(delivered).toBe("delivered");
  // Exactly one delivery, carrying the image the first attempt reserved.
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ idempotencyKey: "dead-host-whole-message" });
  expect(commands[0]!.images).toEqual([imageRef]);
  // And the bytes were published once, not once per attempt.
  expect(stores).toBe(1);
});

/**
 * A RECLAIMED CONVERSATION HOLDS THE PHOTO TOO.
 *
 * The dead-host composer offers attachments, and a reclaimed conversation is
 * precisely where it offers them: the host record is gone, so the runtime
 * snapshot has no session for it at all. That send went down the hold path,
 * which refused every image payload outright — "structured host image delivery
 * is unavailable", 409, nothing reserved, nothing published, no operation id.
 * The operator pressed Send once and the message stayed in a browser tab.
 *
 * The whole payload is admitted here, through the same publication and the
 * same lock the live path takes, BEFORE the host is raised. Asserted on both
 * roads into that path — a conversation with no session at all, and one whose
 * projection is `unhosted` — and across the failure the operator actually hit:
 * the resume fails, and the reservation with its bytes is still there for the
 * retry that lands.
 */
for (const projection of ["missing-session", "unhosted-projection"] as const) {
  test(`a reclaimed ${projection} send of text AND an image reserves the whole message before recovery, and delivers it once`, async () => {
    const { registry, conversation } = registryWithConversation();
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
        endpoint: "stdio:released",
        process: null,
        eventCursor: 11,
        protocolVersion: "v2",
        writerClaimEpoch: 8,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 8,
      claimOwner: "structured-host:stale-owner",
      pendingAction: null,
    });
    expect((await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), {
      conversationId: conversation.id,
      transcriptPath: artifactPath,
    })).condition).toBe("reclaimed");

    const imageRef: StructuredImageRef = { sha256: "e".repeat(64), mime: "image/png", bytes: 67 };
    const reclaimedSnapshot = () => {
      const projected = snapshot(conversation.id, "codex", true);
      if (projection === "missing-session") return { ...projected, sessions: [] };
      projected.sessions[0] = { ...projected.sessions[0]!, hostKind: "unhosted", host: "unhosted" };
      return projected;
    };

    let hosted = false;
    let stores = 0;
    let recoveryCalls = 0;
    const reservedBeforeRecovery: HeldDelivery[] = [];
    const commands: Array<{ idempotencyKey: string; images?: readonly StructuredImageRef[] }> = [];
    const client = {
      readSession: sessionReader(async () => (hosted ? snapshot(conversation.id, "codex", true) : reclaimedSnapshot())),
      command: async (command: { operationId: string; idempotencyKey: string; conversationId: string; kind: string; images?: StructuredImageRef[] }) => {
        commands.push({ idempotencyKey: command.idempotencyKey, images: command.images });
        return {
          operationId: command.operationId,
          replayed: false,
          receipt: {
            operationId: command.operationId,
            idempotencyKey: command.idempotencyKey,
            conversationId: command.conversationId,
            kind: command.kind,
            status: "delivered" as const,
            queuePosition: null,
            at: "2026-09-19T00:00:00.000Z",
            revision: 1,
          },
        };
      },
      operationStatus: async (operationId: string) => ({
        operationId,
        replayed: false,
        receipt: {
          operationId,
          idempotencyKey: "reclaimed-whole-message",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
          queuePosition: null,
          at: "2026-09-19T00:00:01.000Z",
          revision: 2,
        },
      }),
    } as unknown as RuntimeHostClient;

    const dependencies = {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      storeImages: () => { stores += 1; return [imageRef]; },
      previewImageRefs: () => [imageRef],
      kick: () => {},
    };
    const message = {
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId: "reclaimed-whole-message",
      text: "look at this before you continue",
      images: [{ base64: PNG_BASE64, mime: "image/png" }],
    };

    // ── The resume fails: the account lock is busy ────────────────────────────
    const pending = await enqueueStructuredMessage(message, {
      ...dependencies,
      recover: async () => {
        recoveryCalls += 1;
        reservedBeforeRecovery.push(...registry.pendingDeliveries(conversation.id));
        throw new Error("account lock is busy");
      },
    } as never);

    // The whole payload was durable BEFORE the host was raised.
    expect(recoveryCalls).toBe(1);
    expect(reservedBeforeRecovery).toHaveLength(1);
    expect(reservedBeforeRecovery[0]).toMatchObject({
      clientMessageId: "reclaimed-whole-message",
      text: "look at this before you continue",
      payloadKind: "runtime-images",
      recoveryIntent: "reclaimed-host",
    });
    expect(reservedBeforeRecovery[0]!.runtimeImages).toEqual([imageRef]);
    expect(stores).toBe(1);
    // A transient recovery error keeps the same durable operation pending;
    // the queue remains its sole actuator while the host becomes ready.
    expect(pending).toMatchObject({ ok: true, outcome: "held" });
    expect((pending as { operationId?: string }).operationId)
      .toBe(reservedBeforeRecovery[0]!.command.operationId);
    expect(commands).toHaveLength(0);

    // ── The failure preserved it: same key, same bytes, still the only row ────
    const preserved = registry.pendingDeliveries(conversation.id);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]!.runtimeImages).toEqual([imageRef]);
    expect(preserved[0]!.command.operationId).toBe(reservedBeforeRecovery[0]!.command.operationId);

    // ── The retry resumes the host, and the message lands exactly once ────────
    const accepted = await enqueueStructuredMessage(message, {
      ...dependencies,
      recover: async () => {
        recoveryCalls += 1;
        recordStructuredOwner(registry, conversation);
        hosted = true;
        return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
      },
    } as never);
    expect(accepted).toMatchObject({ ok: true, outcome: "held" });
    /* One reservation, still the first one: a retry under the same key adopts
       the row that already exists rather than minting a second message. The
       bytes may be re-offered to the store, which is content-addressed and
       answers with the same refs, but nothing new is reserved. */
    expect(registry.pendingDeliveries(conversation.id)).toHaveLength(1);
    expect(registry.pendingDeliveries(conversation.id)[0]!.command.operationId)
      .toBe(reservedBeforeRecovery[0]!.command.operationId);
    expect(registry.pendingDeliveries(conversation.id)[0]!.runtimeImages).toEqual([imageRef]);

    const reservation = registry.pendingDeliveries(conversation.id)[0]!;
    const delivered = await deliverHeldStructuredMessage({
      conversationId: conversation.id,
      path: artifactPath,
      deliveryId: reservation.command.operationId,
      clientMessageId: "reclaimed-whole-message",
      text: reservation.text,
      imageRefs: reservation.runtimeImages,
      command: reservation.command,
    }, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
    });

    expect(delivered).toBe("delivered");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ idempotencyKey: "reclaimed-whole-message" });
    expect(commands[0]!.images).toEqual([imageRef]);
  });
}

for (const withImage of [false, true]) {
  test(`send admission waits for a short account mutation (${withImage ? "image" : "text"})`, async () => {
    const { withAccountMutationLockAsync } = await import("@/lib/accounts/accountMutation");
    const { registry, conversation } = registryWithConversation("default", "claude");
    const imageRef: StructuredImageRef = { sha256: "b".repeat(64), mime: "image/png", bytes: 67 };
    let commands = 0;
    const client = {
      readSession: sessionReader(async () => snapshot(conversation.id, "claude", true)),
      command: async () => {
        commands += 1;
        return { operationId: "wait-send", replayed: false, receipt: { operationId: "wait-send", idempotencyKey: "wait-send-key", conversationId: conversation.id,
          kind: "send", status: "queued", text: "hello", imageCount: withImage ? 1 : 0, at: new Date().toISOString(), revision: 1 } };
      },
    } as unknown as RuntimeHostClient;
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withAccountMutationLockAsync(async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); }, { holder: "short mutation" });
    await ready;
    const send = enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, clientMessageId: "wait-send-key", text: "hello",
      ...(withImage ? { images: [{ base64: PNG_BASE64, mime: "image/png" }] } : {}) }, {
      enabled: () => true, client: () => client, registry: () => registry, storeImages: () => [imageRef], previewImageRefs: () => [imageRef], kick: () => {},
    });
    try {
      await Bun.sleep(30);
      expect(commands).toBe(0);
      release(); await holder;
      expect(await send).toMatchObject({ ok: true, outcome: "queued" });
      expect(commands).toBe(1);
    } finally { release(); await holder; await send.catch(() => {}); }
  });
}

function sessionReader(read: () => Promise<RuntimeSnapshot>): NonNullable<RuntimeHostClient["readSession"]> {
  return async identity => {
    const state = await read();
    return state.sessions.find(row => row.conversationId === identity.conversationId)
      ?? state.sessions.find(row => row.artifactPath === identity.artifactPath) ?? null;
  };
}


test("one recovered session cannot mark an unfinished startup pass ready", async () => {
  const status = await import("./startupStatus");
  status.markStructuredHostStartupProgress({ phase: "publishing historical host fallbacks", completedHosts: 0, totalHosts: null });
  status.markStructuredHostStartupFailed();
  const { registry } = registryWithConversation();
  try {
    await enqueueStructuredMessage({ path: artifactPath, text: "observe one session", hasImages: true }, {
      enabled: () => true, registry: () => registry,
      client: () => ({ readSession: sessionReader(async () => snapshot()) }) as unknown as RuntimeHostClient,
    });
    expect(status.structuredStartupStatus({ LLV_STRUCTURED_HOSTS: "1" })?.state).toBe("failed");
    expect(status.didStructuredHostStartupFail()).toBe(true);
  } finally { registry.close(); }
});

/* docs/design/ghost-seat.md §4: a seat's deputy takes its one ask and nothing
   after it. Any later message — a worker's report, another agent's send, the
   operator's composer — is refused before a registry read or a host is
   touched, so an ended ghost is never resumed and a live one never gets a
   second turn. Only the ghost route's own keyed first message passes. */
test("a message to a seat's deputy is refused before anything is reserved or resumed", async () => {
  const { beginDeputy, recordDeputyFork, activateDeputy, endDeputy, deputyMessageKey } = await import("@/lib/orchestrator/deputies");
  const previousStateDir = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(sandbox, "deputy-state-"));
  try {
    const begun = beginDeputy({
      project: "proj-ghost", seatConversationId: "conversation_seat", seatEpoch: 1, seatPath: "/sessions/seat.jsonl",
      clientRequestId: "ask-1", ask: { text: "file a task", images: 0, sender: null },
    });
    if (begun.kind !== "begun") throw new Error("deputy did not begin");
    const askId = begun.deputy.askId;
    recordDeputyFork(askId, { deputyConversationId: conversationId, artifactPath, forkRecordCount: 2 });
    let touched = 0;
    const untouched = {
      enabled: () => true,
      client: () => { touched += 1; throw new Error("reached the host"); },
      registry: () => { touched += 1; throw new Error("reached the registry"); },
    } as const;
    const send = (clientMessageId: string, target: { conversationId?: string; path: string } = { conversationId, path: "" }) =>
      enqueueStructuredMessage({ ...target, clientMessageId, text: "worker report" }, untouched);

    /* Pending: the route's own first message is admitted to the delivery path… */
    await expect(send(deputyMessageKey(askId))).rejects.toThrow("reached the registry");
    touched = 0;
    /* …and nothing else is. */
    expect(await send("mcp_send_worker")).toMatchObject({ ok: false, code: "deputy_conversation_closed", status: 409, seatConversationId: "conversation_seat" });
    activateDeputy(askId);
    expect(await send("mcp_send_worker")).toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    expect(await send(deputyMessageKey(askId))).toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    endDeputy(askId, { outcome: "done" });
    expect(await send("mcp_send_worker")).toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    /* Addressed by transcript alone, as `/api/conversation-host` may be. */
    expect(await send("mcp_send_worker", { path: artifactPath })).toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    expect(touched).toBe(0);
  } finally {
    if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDir;
  }
});

/* #1835 × ghost-seat §4: a release cuts every in-flight turn, a live ghost's
   included, and owes each one continuation. That continuation is the Viewer's
   own, under the obligation's key, and it resumes the one job; everything
   else, including the same text and origin sent by a caller, stays refused. */
test("a live deputy takes the Viewer's own interruption continuation and nothing else", async () => {
  const { beginDeputy, recordDeputyFork, activateDeputy, endDeputy } = await import("@/lib/orchestrator/deputies");
  const { RECOVERY_NOTICE_ORIGIN } = await import("./recoveryNotices");
  const { interruptionObligationId } = await import("./interruptionObligations");
  const previousStateDir = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(sandbox, "deputy-state-"));
  try {
    const begun = beginDeputy({
      project: "proj-ghost", seatConversationId: "conversation_seat", seatEpoch: 1, seatPath: "/sessions/seat.jsonl",
      clientRequestId: "ask-1", ask: { text: "file a task", images: 0, sender: null },
    });
    if (begun.kind !== "begun") throw new Error("deputy did not begin");
    const askId = begun.deputy.askId;
    recordDeputyFork(askId, { deputyConversationId: conversationId, artifactPath, forkRecordCount: 2 });
    activateDeputy(askId);
    const obligationId = interruptionObligationId({
      conversationId, hostKey: "host-key", owner: { pid: 4242, startIdentity: "boot-1" }, turnRef: "turn-1", boundary: "b-1",
    } as Parameters<typeof interruptionObligationId>[0]);
    const untouched = {
      enabled: () => true,
      client: () => { throw new Error("reached the host"); },
      registry: () => { throw new Error("reached the registry"); },
    } as const;
    const continuation = { conversationId, path: "", clientMessageId: obligationId, text: "continue", origin: RECOVERY_NOTICE_ORIGIN };

    /* Startup recovery's continuation passes the fence to the delivery path. */
    await expect(enqueueStructuredMessage(continuation, { ...untouched, interruptionContinuation: true })).rejects.toThrow("reached the registry");
    /* The same key and origin from anyone else — a request body can carry
       both — is refused. */
    expect(await enqueueStructuredMessage(continuation, untouched)).toMatchObject({ ok: false, code: "deputy_conversation_closed", status: 409 });
    /* The recovery flag admits only an obligation's key under the recovery origin. */
    expect(await enqueueStructuredMessage({ ...continuation, clientMessageId: "mcp_send_worker" }, { ...untouched, interruptionContinuation: true }))
      .toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    expect(await enqueueStructuredMessage({ ...continuation, origin: { kind: "operator" } }, { ...untouched, interruptionContinuation: true }))
      .toMatchObject({ ok: false, code: "deputy_conversation_closed" });
    /* An operator or worker message to the same live deputy stays refused. */
    expect(await enqueueStructuredMessage({ conversationId, path: "", clientMessageId: "composer_1", text: "and also…", origin: { kind: "operator" } }, untouched))
      .toMatchObject({ ok: false, code: "deputy_conversation_closed" });

    /* An ended deputy takes no continuation: its job is over. */
    endDeputy(askId, { outcome: "timeout" });
    expect(await enqueueStructuredMessage(continuation, { ...untouched, interruptionContinuation: true }))
      .toMatchObject({ ok: false, code: "deputy_conversation_closed" });
  } finally {
    if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDir;
  }
});


test.each(["timeout", "revoked", "obsolete", "ended-after-read", "ended-during-recovery", "pending"] as const)(
  "a reclaimed-host drain fences a deputy's %s attempt before recovery or send",
  async scenario => {
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
    const { beginDeputy, deputyMessageKey, endDeputy, readDeputies, recordDeputyFork, retryDeputy } = await import("@/lib/orchestrator/deputies");
    const { sweepDeputies } = await import("@/lib/orchestrator/deputySweep");
    const previousStateDir = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(sandbox, `deputy-drain-${scenario}-`));
    const { registry, conversation } = registryWithConversation();
    try {
      const project = `deputy-drain-${scenario}`;
      const seatPath = `/sessions/${scenario}-seat.jsonl`;
      const activateSeat = (id: string, key: string, transcript: string) => {
        beginOrchestratorSeatIntent({ project, mandate: "coordinate work", clientRequestId: key, mode: "existing",
          now: "2026-10-15T20:00:00.000Z" });
        completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId: id, path: transcript,
          now: "2026-10-15T20:00:00.000Z" });
      };
      activateSeat("conversation_seat", "seat-first", seatPath);
      const seat = orchestratorSeatFor(project).active!;
      const startedAt = scenario === "timeout" ? new Date(Date.now() - 60 * 60_000) : new Date();
      const begun = beginDeputy({ project, seatConversationId: seat.conversationId!, seatEpoch: seat.seatEpoch,
        seatPath, clientRequestId: `ask-${scenario}`, ask: { text: "Explain the parallel failure", images: 0, sender: null }, now: startedAt });
      if (begun.kind !== "begun") throw new Error("the deputy fixture did not begin");
      recordDeputyFork(begun.deputy.askId, { deputyConversationId: conversation.id, artifactPath, forkRecordCount: 0 });
      recordStructuredOwner(registry, conversation);
      const generation = conversation.generations.at(-1)!;
      const registryKey = `${conversation.engine}:${generation.id}`;
      const owner = registry.readOnlySnapshot().entries[registryKey]!;
      registry.upsert({ ...owner, status: "dead", claimOwner: null,
        structuredHost: owner.structuredHost ? { ...owner.structuredHost, process: null } : null });
      const clientMessageId = deputyMessageKey(begun.deputy.askId, 0);
      const held = registry.holdDelivery(conversation.id, "Explain the parallel failure", clientMessageId, "text", [], null,
        { origin: { kind: "operator" } }, { recoveryIntent: "reclaimed-host" });
      expect(held).toMatchObject({ state: "assigned", attempts: 0, recoveryIntent: "reclaimed-host" });

      if (scenario === "timeout") {
        let cleanupAttempts = 0;
        await sweepDeputies({
          now: () => new Date(),
          deputies: readDeputies,
          activeSeat: key => orchestratorSeatFor(key).active,
          runtime: async () => null,
          ownLines: () => [],
          interrupt: async () => { cleanupAttempts++; throw new Error("runtime host is offline"); },
          release: async () => { cleanupAttempts++; throw new Error("runtime host is offline"); },
          noteSeat: async () => "queued",
        });
        expect(readDeputies()[0]).toMatchObject({ state: "ended", outcome: "timeout" });
        expect(cleanupAttempts).toBe(2);
      } else if (scenario === "revoked") {
        activateSeat("conversation_replacement", "seat-replacement", "/sessions/replacement-seat.jsonl");
      } else if (scenario === "obsolete") {
        endDeputy(begun.deputy.askId, { outcome: "timeout", expectedAttempt: 0 });
        expect(retryDeputy(begun.deputy.askId, "retry-current-attempt", 0)).toMatchObject({ state: "pending", attempt: 1 });
      }

      let resumed = false;
      let recoveries = 0;
      const received: string[] = [];
      const runtime = {
        readSession: sessionReader(async () => {
          if (scenario === "ended-after-read") endDeputy(begun.deputy.askId, { outcome: "timeout", expectedAttempt: 0 });
          return resumed ? snapshot(conversation.id) : { ...snapshot(conversation.id), sessions: [] };
        }),
        operationStatus: async (operationId: string) => ({ operationId, replayed: false, receipt: { operationId,
          idempotencyKey: clientMessageId, conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
          at: "2026-10-15T20:36:20.000Z", revision: 1 } }),
        command: async (command: { operationId: string; idempotencyKey: string; text: string }) => {
          received.push(command.text);
          return { operationId: command.operationId, replayed: false, receipt: { operationId: command.operationId,
            idempotencyKey: command.idempotencyKey, conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
            at: "2026-10-15T20:36:20.000Z", revision: 1 } };
        },
      } as unknown as RuntimeHostClient;
      const delivery = {
        deliver: async ({ delivery: row, path, clientMessageId: messageId }: { delivery: HeldDelivery; path: string; clientMessageId: string }) =>
          await deliverHeldStructuredMessage({ conversationId: row.conversationId, runtimeConversationId: row.runtimeConversationId,
            path, clientMessageId: messageId, deliveryId: row.id, text: row.text, command: row.command }, {
            enabled: () => true, registry: () => registry, client: () => runtime, kick: () => {},
            recover: async request => {
              recoveries++;
              if (scenario === "ended-during-recovery") endDeputy(begun.deputy.askId, { outcome: "timeout", expectedAttempt: 0 });
              request.authorityGuard?.();
              recordStructuredOwner(registry, conversation);
              resumed = true;
              return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true } as const;
            },
          }) ?? "delivery-uncertain",
      };
      for (let pass = 0; pass < 3; pass++) await reconcileMigrations({} as never, delivery, registry);

      if (scenario === "pending") {
        expect(recoveries).toBe(1);
        expect(received).toEqual(["Explain the parallel failure"]);
        expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
      } else {
        expect(resumed).toBe(false);
        expect(recoveries).toBe(scenario === "ended-during-recovery" ? 1 : 0);
        expect(received).toEqual([]);
        expect(registry.readOnlySnapshot().heldDeliveries[held.id]).toMatchObject({ state: "failed", error: expect.any(String) });
      }
    } finally {
      registry.close();
      if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousStateDir;
    }
  },
);

test("revoked-after-final-fence: queued seat rotation never dispatches under revoked authority", async () => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
  const { beginDeputy, deputyMessageKey, recordDeputyFork } = await import("@/lib/orchestrator/deputies");
  const { withAccountMutationLockAsync } = await import("@/lib/accounts/accountMutation");
  const previousStateDir = process.env.LLV_STATE_DIR;
  const fixedNow = Date.parse("2026-10-15T20:00:00.000Z");
  const clock = spyOn(Date, "now").mockReturnValue(fixedNow);
  const testStateDir = fs.mkdtempSync(path.join(sandbox, "deputy-final-fence-"));
  process.env.LLV_STATE_DIR = testStateDir;
  const { registry, conversation } = registryWithConversation();
  let rotation: Promise<void> | undefined;
  try {
    const project = "deputy-final-fence";
    const activateSeat = (id: string, key: string, transcript: string) => {
      beginOrchestratorSeatIntent({ project, mandate: "coordinate work", clientRequestId: key, mode: "existing",
        now: "2026-10-15T20:00:00.000Z" });
      completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId: id, path: transcript,
        now: "2026-10-15T20:00:00.000Z" });
    };
    activateSeat("conversation_seat", "seat-first", "/sessions/seat.jsonl");
    const seat = orchestratorSeatFor(project).active!;
    const begun = beginDeputy({ project, seatConversationId: seat.conversationId!, seatEpoch: seat.seatEpoch,
      seatPath: seat.path, clientRequestId: "ask-final-fence",
      ask: { text: "Explain the parallel failure", images: 0, sender: null },
      now: new Date(fixedNow), askId: "deputy_final_fence" });
    if (begun.kind !== "begun") throw new Error("the deputy fixture did not begin");
    recordDeputyFork(begun.deputy.askId, { deputyConversationId: conversation.id, artifactPath, forkRecordCount: 0 });
    recordStructuredOwner(registry, conversation);
    const generation = conversation.generations.at(-1)!;
    const registryKey = conversation.engine + ":" + generation.id;
    const owner = registry.readOnlySnapshot().entries[registryKey]!;
    registry.upsert({ ...owner, status: "dead", claimOwner: null,
      structuredHost: owner.structuredHost ? { ...owner.structuredHost, process: null } : null });
    const clientMessageId = deputyMessageKey(begun.deputy.askId, 0);
    const held = registry.holdDelivery(conversation.id, "Explain the parallel failure", clientMessageId, "text", [], null,
      { origin: { kind: "operator" } }, { recoveryIntent: "reclaimed-host" });
    expect(held).toMatchObject({ state: "assigned", attempts: 0, recoveryIntent: "reclaimed-host" });

    const progress = new DeliveryProgressStore(null);
    const originalNote = progress.note.bind(progress);
    spyOn(progress, "note").mockImplementation((operationId, targetConversationId, note) => {
      originalNote(operationId, targetConversationId, note);
      if (note.waitReason !== "dispatching" || rotation) return;
      rotation = new Promise<void>((resolve, reject) => {
        queueMicrotask(() => {
          void withAccountMutationLockAsync(() => {
            activateSeat("conversation_replacement", "seat-replacement", "/sessions/replacement-seat.jsonl");
          }, { caller: "test seat rotation" }).then(resolve, reject);
        });
      });
    });

    let resumed = false;
    const received: string[] = [];
    const seatAtDispatch: (string | null)[] = [];
    const runtime = {
      readSession: sessionReader(async () => resumed ? snapshot(conversation.id) : { ...snapshot(conversation.id), sessions: [] }),
      operationStatus: async (operationId: string) => ({ operationId, replayed: false, receipt: { operationId,
        idempotencyKey: clientMessageId, conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
        at: "2026-10-15T20:36:20.000Z", revision: 1 } }),
      command: async (command: { operationId: string; idempotencyKey: string; text: string }) => {
        seatAtDispatch.push(orchestratorSeatFor(project).active?.conversationId ?? null);
        received.push(command.text);
        return { operationId: command.operationId, replayed: false, receipt: { operationId: command.operationId,
          idempotencyKey: command.idempotencyKey, conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
          at: "2026-10-15T20:36:20.000Z", revision: 1 } };
      },
    } as unknown as RuntimeHostClient;
    const delivery = {
      deliver: async ({ delivery: row, path, clientMessageId: messageId }: { delivery: HeldDelivery; path: string; clientMessageId: string }) =>
        await deliverHeldStructuredMessage({ conversationId: row.conversationId, runtimeConversationId: row.runtimeConversationId,
          path, clientMessageId: messageId, deliveryId: row.id, text: row.text, command: row.command }, {
          enabled: () => true, registry: () => registry, client: () => runtime, kick: () => {}, progress,
          recover: async request => {
            request.authorityGuard?.();
            recordStructuredOwner(registry, conversation);
            resumed = true;
            return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true } as const;
          },
        }) ?? "delivery-uncertain",
    };
    for (let pass = 0; pass < 3; pass++) await reconcileMigrations({} as never, delivery, registry);
    await rotation;
    expect(orchestratorSeatFor(project).active?.conversationId).toBe("conversation_replacement");
    expect(received.length).toBeLessThanOrEqual(1);
    expect(seatAtDispatch).toEqual(received.map(() => "conversation_seat"));
    if (received.length) {
      expect(received).toEqual(["Explain the parallel failure"]);
      expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
    } else {
      expect(registry.readOnlySnapshot().heldDeliveries[held.id]).toMatchObject({ state: "failed", error: expect.any(String) });
    }
  } finally {
    if (rotation) await rotation;
    clock.mockRestore();
    registry.close();
    fs.rmSync(testStateDir, { recursive: true, force: true });
    if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDir;
  }
});

test("a dead-host resume that throws leaves the accepted send recorded as awaiting-host with its deadline", async () => {
  /* docs/design/delivery-progress-and-drain.md, P4: the reservation exists
     before the resume, so the send is accepted, and its record says what it
     waits on while the resume runs and after it fails. */
  const { registry, conversation } = registryWithConversation();
  const deadSnapshot = snapshot(conversation.id);
  deadSnapshot.sessions[0] = { ...deadSnapshot.sessions[0]!, host: "dead" };
  const progress = new DeliveryProgressStore(null);
  let duringResume: ReturnType<DeliveryProgressStore["get"]> = null;
  const client = {
    readSession: sessionReader(async () => deadSnapshot),
    command: async () => { throw new Error("nothing may be commanded"); },
  } as unknown as RuntimeHostClient;
  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "resume-throws",
    text: "keep this through a failed resume",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    progress,
    recover: async (request: { operationId?: string }) => {
      duringResume = { ...progress.get(request.operationId!)! };
      throw new Error("recovery spawn failed");
    },
    kick: () => {},
  } as never);

  /* Read before matching: the matcher writes into what it inspects. */
  const operationId = (result as { operationId: string }).operationId;
  expect(typeof operationId).toBe("string");
  expect(result).toMatchObject({ ok: true, outcome: "held" });
  expect(duringResume).toMatchObject({ waitReason: "recovering-host", originalKey: "resume-throws", nextWakeAt: null });
  const record = progress.get(operationId)!;
  expect(record).toMatchObject({ waitReason: "awaiting-host", originalKey: "resume-throws", kind: "send", terminal: null, deadlinePolicy: "settlement-window" });
  expect(record.detail).toContain("recovery spawn failed");
  expect(record.deadlineAt).not.toBeNull();
  expect(record.nextWakeAt).not.toBeNull();
});

/* docs/design/delivery-progress-and-drain.md, P16 and A1: a same-key replay
   that finds the runtime host out of reach is answered from the reservation
   already written. The queue leads that send's record now, so the replay
   leaves its phase, clocks and stall, and still wakes the drain. */
test("an outage replay of a send the queue is dispatching keeps the queue's record, its clocks and its stall, and answers the same operation", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let clock = Date.parse("2026-07-13T00:00:00.000Z");
  const progress = new DeliveryProgressStore(null, () => clock);
  const commanded: string[] = [];
  const request = { path: artifactPath, conversationId: conversation.id, clientMessageId: "outage-replay-key", text: "the instruction the queue is sending" };
  const live = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commanded.push(command.operationId!);
      return { operationId: command.operationId, replayed: false, receipt: {
        operationId: command.operationId, idempotencyKey: "outage-replay-key", conversationId: conversation.id, kind: "send",
        status: "queued", text: request.text, imageCount: 0, at: "2026-07-13T00:00:00.000Z", revision: 1,
      } };
    },
  } as unknown as RuntimeHostClient;
  const admitted = await enqueueStructuredMessage(request, { enabled: () => true, client: () => live, registry: () => registry, progress, kick: () => {} });
  expect(admitted).toMatchObject({ ok: true, outcome: "queued" });
  const operationId = (admitted as { operationId: string }).operationId;
  /* The queue listed it and is handing it over; the hand-over outlived the bound. */
  progress.note(operationId, conversation.id, { waitReason: "dispatching", detail: "handing the message to the host", executorId: "queue-executor", nextWakeMs: 30_000 });
  clock += 5_000;
  progress.stalled(operationId);
  const before = structuredClone(progress.get(operationId)!);
  expect(before.stalledSince).not.toBeNull();
  clock += 5_000;
  let ticks = 0;
  const unreadable = {
    readSession: async () => { throw new Error("runtime session read failed"); },
    command: async () => { throw new Error("no command may be dispatched"); },
  } as unknown as RuntimeHostClient;
  const replay = await enqueueStructuredMessage(request, { enabled: () => true, client: () => unreadable, registry: () => registry, progress,
    requestMigrationTick: () => { ticks += 1; }, kick: () => {} });
  expect(replay).toMatchObject({ ok: true, outcome: "held", operationId });
  expect(progress.get(operationId)).toEqual(before);
  const unreachable = await enqueueStructuredMessage(request, { enabled: () => true, client: () => null, registry: () => registry, progress,
    requestMigrationTick: () => { ticks += 1; }, kick: () => {} });
  expect(unreachable).toMatchObject({ ok: true, outcome: "held", operationId });
  expect(progress.get(operationId)).toEqual(before);
  expect(ticks).toBe(2);
  expect(commanded).toEqual([operationId]);
  registry.close();
});

test("an outage replay continues the record an earlier outage admission wrote, without restarting its clocks", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let clock = Date.parse("2026-07-13T00:00:00.000Z");
  const progress = new DeliveryProgressStore(null, () => clock);
  const request = { path: artifactPath, conversationId: conversation.id, clientMessageId: "outage-continued-key", text: "held through the outage" };
  const dependencies = { enabled: () => true, client: () => null, registry: () => registry, progress, requestMigrationTick: () => {}, kick: () => {} };
  const first = await enqueueStructuredMessage(request, dependencies);
  expect(first).toMatchObject({ ok: true, outcome: "held" });
  const operationId = (first as { operationId: string }).operationId;
  const opened = structuredClone(progress.get(operationId)!);
  expect(opened).toMatchObject({ waitReason: "evidence-unreadable", originalKey: "outage-continued-key", executorId: null, terminal: null });
  clock += 5_000;
  expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({ ok: true, outcome: "held", operationId });
  expect(progress.get(operationId)).toMatchObject({ waitReason: "evidence-unreadable", phaseSince: opened.phaseSince, lastProgressAt: opened.lastProgressAt, attempt: opened.attempt });
  registry.close();
});

function reclaimedOwner(registry: AgentRegistry, conversation: ReturnType<typeof registryWithConversation>["conversation"]): void {
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path, cwd: generation.launchProfile.cwd, accountId: generation.accountId,
    launchProfile: generation.launchProfile, status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 11, protocolVersion: "v2",
      writerClaimEpoch: 8, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 8, claimOwner: "structured-host:stale-owner", pendingAction: null,
  });
}

/* docs/design/delivery-progress-and-drain.md, P9 and A5, the lost-ack branch:
   a reconcile performs a recovery, a session read and a republish of its own.
   On a record no queue executor leads, each is named while it lasts; one a
   queue executor leads keeps its phase, clocks and stall. */
test("an uncertain send's reconcile names the host's recovery on a record no queue leads and stalls within the bound, and leaves a queue-led record as it was", async () => {
  const { StructuredDeliveryQueue } = await import("./structuredDeliveryQueue");
  const { registry, conversation } = registryWithConversation();
  reclaimedOwner(registry, conversation);
  const generation = conversation.generations.at(-1)!;
  let clock = Date.parse("2026-07-13T00:00:00.000Z");
  const progress = new DeliveryProgressStore(null, () => clock);
  const reconcileOnce = (held: HeldDelivery, recover: () => Promise<null>) => deliverHeldStructuredMessage({
    conversationId: conversation.id, path: artifactPath, deliveryId: held.id, clientMessageId: held.clientMessageId!, text: held.text,
    command: held.command, reconcileUncertain: true,
  }, {
    enabled: () => true, registry: () => registry, progress, kick: () => {},
    client: () => ({ readSession: async () => null, command: async () => { throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
    recover,
  });
  const lost = registry.holdDelivery(conversation.id, "the admission lost its acknowledgement", "reconcile-recovery-key");
  registry.beginDeliveryAttempt(lost.id, generation.id);
  const operationId = lost.command.operationId;
  progress.note(operationId, conversation.id, { waitReason: "evidence-unreadable", detail: "the runtime journal did not acknowledge the admission: socket closed", originalKey: "reconcile-recovery-key" });
  let refuse: (() => void) | undefined;
  const reconciling = reconcileOnce(lost, () => new Promise((resolve) => { refuse = () => resolve(null); }));
  for (let attempt = 0; attempt < 200 && !refuse; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(typeof refuse).toBe("function");
  clock += 5_000;
  const queue = new StructuredDeliveryQueue({ effects: async () => [], transition: async () => {}, status: async () => null, progress },
    () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
  await queue.tick();
  const recovering = progress.get(operationId)!;
  expect(recovering).toMatchObject({ waitReason: "recovering-host", originalKey: "reconcile-recovery-key", terminal: null });
  expect(typeof recovering.stalledSince).toBe("string");
  expect(clock - Date.parse(recovering.phaseSince)).toBeLessThanOrEqual(10_000);
  expect(recovering.attempt).toBe(0);
  refuse!();
  await reconciling;

  const led = registry.holdDelivery(conversation.id, "the queue is dispatching this", "reconcile-led-key");
  registry.beginDeliveryAttempt(led.id, generation.id);
  progress.note(led.command.operationId, conversation.id, { waitReason: "dispatching", executorId: "queue-executor", nextWakeMs: 30_000, originalKey: "reconcile-led-key" });
  clock += 5_000;
  progress.stalled(led.command.operationId);
  const before = structuredClone(progress.get(led.command.operationId)!);
  await reconcileOnce(led, async () => null);
  expect(progress.get(led.command.operationId)).toEqual(before);
  registry.close();
});

test("an uncertain send's reconcile whose session read hangs names that read on a record no queue leads", async () => {
  const { STRUCTURED_DELIVERY_TIMING } = await import("./structuredDeliveryQueue");
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const progress = new DeliveryProgressStore(null);
  const lost = registry.holdDelivery(conversation.id, "the admission lost its acknowledgement", "reconcile-read-key");
  registry.beginDeliveryAttempt(lost.id, conversation.generations.at(-1)!.id);
  const operationId = lost.command.operationId;
  progress.note(operationId, conversation.id, { waitReason: "evidence-unreadable", detail: "the runtime journal did not acknowledge the admission: socket closed", originalKey: "reconcile-read-key" });
  const stallMs = STRUCTURED_DELIVERY_TIMING.stallMs;
  STRUCTURED_DELIVERY_TIMING.stallMs = 40;
  let answer: (() => void) | undefined;
  try {
    const reconciling = deliverHeldStructuredMessage({
      conversationId: conversation.id, path: artifactPath, deliveryId: lost.id, clientMessageId: "reconcile-read-key", text: lost.text,
      command: lost.command, reconcileUncertain: true,
    }, {
      enabled: () => true, registry: () => registry, progress, kick: () => {},
      client: () => ({
        readSession: () => new Promise((resolve) => { answer = () => resolve(null); }),
        command: async () => { throw new Error("nothing may be commanded"); },
      }) as unknown as RuntimeHostClient,
      recover: async () => null,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(progress.get(operationId)).toMatchObject({ waitReason: "checking", detail: "reading the recipient's runtime session", terminal: null });
    answer!();
    await reconciling;
  } finally {
    STRUCTURED_DELIVERY_TIMING.stallMs = stallMs;
    registry.close();
  }
});

/* docs/design/delivery-progress-and-drain.md, P9: the inventory sidecar owns
   no progress store, so the waits before the journal holds a structured send
   would be recorded nowhere there. It claims nothing; the Viewer's pass makes
   the recovery, on the send's original-key record, once. */
test("the inventory sidecar's drain claims no structured send, and the Viewer's pass records the host's recovery on the original key", async () => {
  const { createMigrationDeliveryPort } = await import("@/lib/accounts/migration/deliveryPort");
  const { registry, conversation } = registryWithConversation();
  reclaimedOwner(registry, conversation);
  const held = registry.holdDelivery(conversation.id, "deliver after the host recovers", "sidecar-recovery-key");
  expect(held.state).toBe("assigned");
  const progress = new DeliveryProgressStore(null);
  progress.note(held.command.operationId, conversation.id, { waitReason: "awaiting-host", originalKey: "sidecar-recovery-key" });
  const before = structuredClone(registry.snapshot().heldDeliveries[held.id]);
  let sidecarCalls = 0;
  const previous = process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER;
  process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER = "1";
  try {
    await drainHeldDeliveries(conversation.id, createMigrationDeliveryPort({
      progress: null,
      structuredDelivery: async () => { sidecarCalls += 1; return "held"; },
    }), registry);
  } finally {
    if (previous === undefined) delete process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER;
    else process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER = previous;
  }
  expect(sidecarCalls).toBe(0);
  expect(registry.snapshot().heldDeliveries[held.id]).toEqual(before);
  expect(progress.get(held.command.operationId)).toMatchObject({ waitReason: "awaiting-host" });

  let recoveries = 0;
  let release: (() => void) | undefined;
  const draining = drainHeldDeliveries(conversation.id, createMigrationDeliveryPort({
    progress,
    structuredDelivery: (request, dependencies) => deliverHeldStructuredMessage(request, {
      ...dependencies, enabled: () => true, registry: () => registry, kick: () => {},
      client: () => ({ readSession: async () => null, command: async () => { throw new Error("nothing may be commanded"); } }) as unknown as RuntimeHostClient,
      recover: () => { recoveries += 1; return new Promise((resolve) => { release = () => resolve(null); }); },
    }),
  }), registry);
  for (let attempt = 0; attempt < 200 && !release; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(progress.get(held.command.operationId)).toMatchObject({ waitReason: "recovering-host", originalKey: "sidecar-recovery-key", terminal: null });
  release!();
  await draining;
  expect(recoveries).toBe(1);
  registry.close();
});

test.each(["unchanged", "active", "reply-during-read", "reply-before-command"] as const)("automatic continuation admission rechecks idle ownership and stage evidence: %s", scenario => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let commands = 0;
  let guardReads = 0;
  let eligible = true;
  const current = snapshot(conversation.id);
  current.sessions[0]!.writerClaim = "fixture:1";
  if (scenario === "active") Object.assign(current.sessions[0]!, { turn: "running", activeTurnId: "operator-turn" });
  const client = {
    readSession: sessionReader(async () => {
      if (scenario === "reply-during-read") eligible = false;
      return current;
    }),
    command: async (command: Record<string, unknown>) => {
      commands += 1;
      expect(command).toMatchObject({ policy: "queue", turnId: null, onlyIfIdle: { revision: 1, writerClaim: "fixture:1" } });
      return { operationId: command.operationId, replayed: false, receipt: {
        operationId: command.operationId, idempotencyKey: command.idempotencyKey, conversationId: conversation.id,
        kind: "send", status: "queued", at: "2026-10-05T00:00:00Z", revision: 1,
      } };
    },
  } as unknown as RuntimeHostClient;
  return enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, clientMessageId: "automatic-continuation", text: "continue",
    origin: { kind: "agent", role: "pipeline" } }, {
    enabled: () => true, client: () => client, registry: () => registry, kick: () => {},
    idleContinuationAllowed: () => {
      guardReads += 1;
      if (scenario === "reply-before-command" && guardReads === 3) eligible = false;
      return eligible;
    },
  }).then(result => {
    expect(result?.ok).toBe(scenario === "unchanged");
    expect(commands).toBe(scenario === "unchanged" ? 1 : 0);
    const reservations = Object.values(registry.snapshot().heldDeliveries);
    if (scenario === "unchanged") expect(reservations[0]!.command.onlyIfIdle).toEqual({ revision: 1, writerClaim: "fixture:1" });
    if (scenario === "reply-before-command") expect(reservations[0]!.state).toBe("failed");
  });
});


function idleContinuationFixture(options: { republication?: boolean; republicationCount?: number; loseAcknowledgmentAt?: number; queued?: boolean; failAtExecution?: boolean; terminalRejection?: string } = {}) {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const journal = new RuntimeJournal(path.join(sandbox, `continuation-${registryNumber}.sqlite`), { structuredHosts: true });
  const session = snapshot(conversation.id).sessions[0]!;
  session.sessionKey.sessionId = conversation.generations.at(-1)!.id;
  session.writerClaim = "fixture:1";
  const publish = () => journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: { ...session } });
  publish();
  const state = { commands: 0, deliveries: 0, eligible: true, statusUnavailable: false, cancelAtActuation: false, guards: 0 };
  const client = {
    readSession: async () => journal.readSession({ conversationId: conversation.id }),
    operationStatus: async (id: string) => state.statusUnavailable ? null : journal.operationResult(id),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      state.commands += 1;
      if (state.commands <= (options.republicationCount ?? 1) && options.republication) publish();
      let result = journal.executeOperation(command);
      if (result.receipt.status === "queued" && !options.queued) {
        result = journal.transitionOperation(result.operationId, "delivering");
        if (result.receipt.status === "delivering") {
          state.deliveries += 1;
          if (options.failAtExecution) {
            publish();
            result = journal.transitionOperation(result.operationId, options.terminalRejection ? "rejected" : "failed",
              { reason: options.terminalRejection ?? "idle-continuation-cancelled" });
          } else result = journal.transitionOperation(result.operationId, "delivered");
        }
      }
      if (state.commands === options.loseAcknowledgmentAt) throw new Error("fixture lost acknowledgment");
      return result;
    },
  } as unknown as RuntimeHostClient;
  const send = () => enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "provider-stable-cut", text: "Continue this stage", origin: { kind: "agent", role: "pipeline" } }, {
    enabled: () => true, client: () => client,
    registry: () => new AgentRegistry(registry.filename), // Exercise durable retry after a caller restart.
    idleContinuationAllowed: () => {
      state.guards += 1;
      if (state.cancelAtActuation && state.guards % 3 === 0) state.eligible = false;
      return state.eligible;
    },
    kick: () => {}, requestMigrationTick: () => {},
  });
  return { registry, conversation, journal, session, publish, send, state, client };
}

test("synchronous journal rejection keeps its long primary cause and safe retry proof after registry reopen", async () => {
  const primary = "synchronous journal rejection: " + "original cause ".repeat(80);
  const { registry, journal, send, state } = idleContinuationFixture({ failAtExecution: true, terminalRejection: primary });
  try {
    const result = await send();
    expect(result).toMatchObject({ ok: false, receipt: { status: "rejected", reason: primary } });
    expect(state.commands).toBe(1);
    expect(state.deliveries).toBe(1);
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
    const reopened = new AgentRegistry(registry.filename);
    try {
      expect(sendReceiptFor(reopened.deliverySnapshotForOperation(result!.operationId!), result!.operationId!)).toMatchObject({
        state: "failed", reason: expect.stringContaining("accepted for delivery but never executed"),
        primaryFailure: { status: "rejected", reason: primary.slice(0, 2048) }, duplicateRisk: false, resend: "safe",
      });
      expect(Object.values(reopened.snapshot().deliveryOperationOwners).map(owner => owner.terminalDisposition)).toEqual(["lost"]);
    } finally { reopened.close(); }
  } finally { journal.close(); }
});

test("an idle republication rejection retries the stable continuation key exactly once", async () => {
  const fixture = idleContinuationFixture({ republication: true });
  const { registry, conversation, journal, publish, send, state } = fixture;
  try {
    expect(await send()).toMatchObject({ ok: false, status: 409, receipt: { status: "rejected", reason: "idle-continuation-cancelled" } });
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
    expect(state.deliveries).toBe(0);
    const second = await send();
    expect(second).toMatchObject({ ok: true, outcome: "delivered" });
    expect(registry.deliveryAdmissionForKey(conversation.id, "provider-stable-cut"))
      .toMatchObject({ outcome: "admitted", operationId: second!.operationId, state: "delivered" });
    expect(sendReceiptFor(registry.readOnlySnapshot(), second!.operationId!))
      .toMatchObject({ clientMessageId: "provider-stable-cut", state: "delivered", duplicateRisk: false });
    publish();
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered", operationId: second!.operationId });
    expect(state.commands).toBe(2);
    expect(state.deliveries).toBe(1);
  } finally { journal.close(); }
});

test.each(["rejected", "queued", "delivered", "replacement-delivered"] as const)("a lost %s acknowledgment preserves the continuation operation and never duplicates", async outcome => {
  const { journal, publish, send, state } = idleContinuationFixture({
    republication: outcome === "rejected" || outcome === "replacement-delivered",
    loseAcknowledgmentAt: outcome === "replacement-delivered" ? 2 : 1,
    queued: outcome === "queued",
  });
  try {
    const rejected = outcome === "replacement-delivered" ? await send() : null;
    if (rejected) expect(rejected).toMatchObject({ ok: false, receipt: { status: "rejected" } });
    const uncertain = await send();
    expect(uncertain).toMatchObject({ ok: false, transportUncertain: true });
    publish();
    const replay = await send();
    if (outcome === "queued") {
      // Its outstanding effect blocks a new continuation. Reconciliation must
      // keep that operation and must never create a replacement send.
      expect(replay).toMatchObject({ ok: false, admission: "refused" });
      expect(journal.operationResult(uncertain!.operationId!)!.receipt.status).toBe("queued");
    } else {
      expect(replay).toMatchObject({ operationId: uncertain!.operationId });
      expect(replay).toMatchObject(outcome === "rejected" ? { ok: false, receipt: { status: "rejected" } }
        : { ok: true, outcome: "delivered" });
    }
    if (outcome === "rejected") expect(await send()).toMatchObject({ ok: true, outcome: "delivered" });
    expect(state.deliveries).toBe(outcome === "queued" ? 0 : 1);
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(outcome === "queued" ? 1 : 0);
    expect(state.commands).toBe(outcome === "queued" ? 1 : outcome === "delivered" ? 2 : 3);
  } finally { journal.close(); }
});

test.each(["operator-input", "operator-control", "control-at-actuation", "writer", "generation", "active", "missing-proof", "execution-failure"] as const)("a refused continuation still cancels on %s", async change => {
  const { journal, conversation, session, publish, send, state } = idleContinuationFixture({
    republication: change !== "execution-failure", failAtExecution: change === "execution-failure",
  });
  try {
    const first = await send();
    expect(first).toMatchObject({ ok: false, receipt: { status: change === "execution-failure" ? "failed" : "rejected" } });
    if (change === "operator-input") {
      journal.append({ scope: { type: "session", id: conversation.id }, kind: "turn-started", payload: { turnId: "operator-turn" } });
      journal.append({ scope: { type: "session", id: conversation.id }, kind: "turn-ended", payload: { turnId: "operator-turn" } });
      state.eligible = false; // The controller's durable cut evidence records the operator prompt.
    } else if (change === "operator-control") state.eligible = false;
    else if (change === "control-at-actuation") state.cancelAtActuation = true;
    else if (change === "writer") { session.writerClaim = "fixture:2"; publish(); }
    else if (change === "generation") { session.sessionKey = { engine: "codex", sessionId: "replacement-generation" }; publish(); }
    else if (change === "active") { session.turn = "running"; session.activeTurnId = "operator-turn"; publish(); }
    else if (change === "missing-proof") state.statusUnavailable = true;
    else if (change === "execution-failure") publish();
    expect(await send()).toMatchObject({ ok: false, status: 409, admission: "refused" });
    expect(state.commands).toBe(1);
    expect(state.deliveries).toBe(change === "execution-failure" ? 1 : 0);
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
  } finally { journal.close(); }
});


test("repeated confirmed idle republication refusals remain retryable without duplicating delivery", async () => {
  const { journal, send, state } = idleContinuationFixture({ republication: true, republicationCount: 3 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await send()).toMatchObject({ ok: false, receipt: { status: "rejected", reason: "idle-continuation-cancelled" } });
      expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
    }
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered" });
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered" });
    expect(state.commands).toBe(4);
    expect(state.deliveries).toBe(1);
  } finally { journal.close(); }
});

test("the held drain preserves a replacement continuation's journal key after a lost acknowledgment", async () => {
  const options = { republication: true, loseAcknowledgmentAt: 2, queued: true };
  const { registry, conversation, journal, send, state, client } = idleContinuationFixture(options);
  try {
    expect(await send()).toMatchObject({ ok: false, receipt: { status: "rejected" } });
    const uncertain = await send();
    expect(uncertain).toMatchObject({ ok: false, transportUncertain: true });
    const reservation = new AgentRegistry(registry.filename).pendingDeliveries(conversation.id)
      .find(delivery => delivery.command.operationId === uncertain!.operationId)!;
    options.queued = false;
    expect(await deliverHeldStructuredMessage({
      conversationId: conversation.id, path: artifactPath, deliveryId: reservation.command.operationId,
      clientMessageId: reservation.clientMessageId!, text: reservation.text, command: reservation.command,
      reconcileUncertain: true,
    }, { enabled: () => true, registry: () => new AgentRegistry(registry.filename), client: () => client, kick: () => {} })).toBe("delivered");
    expect(state.commands).toBe(3);
    expect(state.deliveries).toBe(1);
    expect(journal.operationResult(uncertain!.operationId!)!.receipt.status).toBe("delivered");
  } finally { journal.close(); }
});

test("a proved pre-execution continuation refusal retries after idle republication", async () => {
  const options = { queued: true };
  const { registry, conversation, journal, send, state, publish } = idleContinuationFixture(options);
  try {
    const first = await send();
    expect(first).toMatchObject({ ok: true, outcome: "queued" });
    publish();
    const refused = journal.transitionOperation(first!.operationId!, "delivering");
    expect(refused.receipt).toMatchObject({ status: "failed", reason: "idle-continuation-pre-execution-refused" });
    registry.recordDeliveryOutcomeForOperation(conversation.id, first!.operationId!, "failed", refused.receipt.reason!);
    expect(state.deliveries).toBe(0);
    options.queued = false;
    const retry = await send();
    expect(retry).toMatchObject({ ok: true, outcome: "delivered" });
    expect(retry!.operationId).not.toBe(first!.operationId);
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered", operationId: retry!.operationId });
    expect(state.deliveries).toBe(1);
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
  } finally { journal.close(); }
});

test.each(["unchanged", "writer", "generation", "active", "missing-proof", "execution-began", "queued-uncertain"] as const)("pre-execution continuation proof preserves %s ownership", async change => {
  const { registry, conversation, journal, session, publish, send, state, client } = idleContinuationFixture({ queued: true });
  try {
    const first = await send();
    if (change === "execution-began") expect(journal.transitionOperation(first!.operationId!, "delivering").receipt.status).toBe("delivering");
    publish();
    if (change !== "queued-uncertain") {
      const refused = change === "execution-began" ? journal.transitionOperation(first!.operationId!, "failed", { reason: "idle-continuation-cancelled" })
        : journal.transitionOperation(first!.operationId!, "delivering");
      expect(refused.receipt).toMatchObject({ status: "failed", reason: change === "execution-began" ? "idle-continuation-cancelled" : "idle-continuation-pre-execution-refused" });
      registry.recordDeliveryOutcomeForOperation(conversation.id, first!.operationId!, "failed", refused.receipt.reason!);
    }
    if (change === "writer") { session.writerClaim = "fixture:2"; publish(); }
    if (change === "generation") { session.sessionKey = { engine: "codex", sessionId: "replacement-generation" }; publish(); }
    if (change === "active") { session.turn = "running"; session.activeTurnId = "operator-turn"; publish(); }
    if (change === "missing-proof") state.statusUnavailable = true;
    expect(await idleContinuationDeliveryRetryable(conversation.id, "provider-stable-cut", { registry: () => new AgentRegistry(registry.filename), client: () => client }))
      .toBe(change === "unchanged");
    expect(await idleContinuationDeliveryRetryEvidence(conversation.id, "provider-stable-cut", { registry: () => new AgentRegistry(registry.filename), client: () => client }))
      .toBe(change === "unchanged" ? true : ["active", "missing-proof", "queued-uncertain"].includes(change) ? null : false);
    state.eligible = false;
    expect(await send()).toMatchObject({ ok: false, admission: "refused" });
    expect(state.deliveries).toBe(0);
  } finally { journal.close(); }
});

test.each(["runtime", "session", "session-error", "journal", "journal-error", "same-revision", "unhosted"] as const)("continuation retry waits for %s evidence and delivers its logical key once", async outage => {
  const { registry, conversation, journal, session, publish, send, state, client } = idleContinuationFixture({ republication: true });
  try {
    expect(await send()).toMatchObject({ ok: false, receipt: { status: "rejected" } });
    const admission = registry.deliveryAdmissionForKey(conversation.id, "provider-stable-cut");
    if (admission.outcome !== "admitted") throw new Error("missing continuation reservation");
    const captured = registry.conversationDeliverySnapshot({ conversationId: conversation.id }).heldDeliveries[admission.deliveryId]!.command.onlyIfIdle!;
    const unavailable = { ...client,
      readSession: async () => {
        if (outage === "session-error") throw new Error("session unavailable");
        const current = journal.readSession({ conversationId: conversation.id })!;
        return outage === "session" ? null : outage === "same-revision" ? { ...current, revision: captured.revision }
          : outage === "unhosted" ? { ...current, host: "unhosted" as const, writerClaim: null } : current;
      },
      operationStatus: async () => { if (outage === "journal-error") throw new Error("journal unavailable"); return null; },
    } as RuntimeHostClient;
    const dependencies = { registry: () => new AgentRegistry(registry.filename), client: () => outage === "runtime" ? null : unavailable };
    expect(await idleContinuationDeliveryRetryEvidence(conversation.id, "provider-stable-cut", dependencies)).toBeNull();
    expect(await idleContinuationDeliveryRetryable(conversation.id, "provider-stable-cut", dependencies)).toBe(false);
    expect(state.commands).toBe(1); expect(state.deliveries).toBe(0);
    publish();
    expect(session.writerClaim).toBe(captured.writerClaim);
    expect(await idleContinuationDeliveryRetryEvidence(conversation.id, "provider-stable-cut", { registry: () => new AgentRegistry(registry.filename), client: () => client })).toBe(true);
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered" });
    expect(await send()).toMatchObject({ ok: true, outcome: "delivered" });
    expect(state.commands).toBe(2); expect(state.deliveries).toBe(1);
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
  } finally { journal.close(); }
});


test.each(["unhosted", "dead", "missing", "republish", "claim cleared"] as const)("a restart-cut continuation recovers idle ownership before admission: %s", async stateAtRestart => {
  const { registry, conversation, journal, session, state, client } = idleContinuationFixture();
  let recoveries = 0;
  let republications = 0;
  const publish = () => journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: { ...session } });
  // A delivered continuation was working when the second release cut it.
  const first = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "stage-provider-first-cut", text: "Continue", origin: { kind: "agent", role: "pipeline" } }, {
    enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, idleContinuationAllowed: () => true,
  });
  expect(first).toMatchObject({ ok: true });
  Object.assign(session, { host: stateAtRestart === "dead" ? "dead" : "unhosted", writerClaim: null, turn: "idle", activeTurnId: null });
  publish();
  const owned = registry.readOnlySnapshot().entries[`codex:${conversation.generations.at(-1)!.id}`]!;
  if (stateAtRestart === "claim cleared") {
    // Startup found the agent process gone: the row keeps its exit and no host claim.
    registry.upsert({ ...owned, status: "dead", structuredHost: null,
      hostExitProcess: { pid: 2_147_483_647, startIdentity: "exited-start", bootEpoch: "exited-boot" } });
    expect(registry.readOnlySnapshot().entries[`codex:${owned.key.sessionId}`]).toMatchObject({ status: "dead", structuredHost: null });
  }
  let missing = stateAtRestart === "missing";
  const restartedClient = { ...client, readSession: async () => missing ? null : journal.readSession({ conversationId: conversation.id }) } as RuntimeHostClient;
  const request = { path: artifactPath, conversationId: conversation.id,
    clientMessageId: "stage-provider-second-cut", text: "Continue", origin: { kind: "agent" as const, role: "pipeline" },
    recoveryAuthorityGuard: () => { expect(state.eligible).toBe(true); } };
  const dependencies = {
    enabled: () => true, registry: () => registry, client: () => restartedClient, kick: () => {},
    idleContinuationAllowed: () => state.eligible,
    republish: async () => {
      republications++;
      if (stateAtRestart !== "republish") return false;
      Object.assign(session, { host: "hosted", writerClaim: "fixture:2" }); publish(); return true;
    },
    recover: async (input: Parameters<typeof recoverDeadStructuredConversation>[0]) => {
      expect(input.authorityGuard).toBe(request.recoveryAuthorityGuard);
      input.authorityGuard?.();
      recoveries++; missing = false;
      if (stateAtRestart === "claim cleared") registry.upsert(owned);
      Object.assign(session, { host: "hosted", writerClaim: "fixture:2" }); publish();
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true } as const;
    },
  };
  try {
    expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({ ok: true, outcome: "delivered" });
    expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({ ok: true, outcome: "delivered" });
    const delivery = registry.deliveryAdmissionForKey(conversation.id, request.clientMessageId);
    expect(delivery.outcome).toBe("admitted");
    if (delivery.outcome === "admitted") {
      expect(registry.conversationDeliverySnapshot({ conversationId: conversation.id }).heldDeliveries[delivery.deliveryId]!.command.onlyIfIdle!.writerClaim).toBe("fixture:2");
    }
    expect(recoveries).toBe(stateAtRestart === "republish" ? 0 : 1);
    expect(republications).toBe(1);
    expect(state.deliveries).toBe(2);
    expect(state.commands).toBe(2);
  } finally { journal.close(); registry.close(); }
});

test("a continuation refuses an unhosted row that never recorded its agent's exit", async () => {
  const { registry, conversation } = registryWithConversation();
  const generation = conversation.generations.at(-1)!;
  registry.upsert({ key: { engine: conversation.engine, sessionId: generation.id }, artifactPath: generation.path,
    cwd: generation.launchProfile.cwd, accountId: generation.accountId, launchProfile: generation.launchProfile,
    status: "unhosted", host: null, structuredHost: null, claimEpoch: 4, claimOwner: null, pendingAction: null });
  let recoveries = 0;
  let commands = 0;
  const session = { ...snapshot(conversation.id).sessions[0]!, host: "unhosted" as const, writerClaim: null };
  const client = { readSession: async () => session, operationStatus: async () => null,
    command: async () => { commands++; throw new Error("nothing may be sent"); } } as unknown as RuntimeHostClient;
  try {
    expect(await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, clientMessageId: "stage-no-exit",
      text: "Continue", origin: { kind: "agent", role: "pipeline" } }, {
      enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, idleContinuationAllowed: () => true,
      republish: async () => false,
      recover: async () => { recoveries++; throw new Error("nothing proves the old agent exited"); },
    })).toMatchObject({ ok: false });
    expect({ recoveries, commands }).toEqual({ recoveries: 0, commands: 0 });
  } finally { registry.close(); }
});

test.each([
  ["published", null],
  ["unavailable", "no runtime session is registered after host recovery"],
  ["stage-changed", "stage eligibility changed during host republication"],
  ["active", "turn=running"],
  ["attention", "attention=1"],
  ["no-writer", "has no writer claim"],
] as const)("a missing restart-cut projection republishes its live durable owner: %s", async (scenario, reason) => {
  const { registry, conversation, journal, session, publish, state, client } = idleContinuationFixture();
  const generation = conversation.generations.at(-1)!;
  const key = { engine: conversation.engine, sessionId: generation.id };
  const entry = registry.readOnlySnapshot().entries[`codex:${generation.id}`]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  let missing = true;
  let republications = 0;
  let recoveries = 0;
  let spawns = 0;
  const restartedClient = { ...client, readSession: async () => missing ? null : journal.readSession({ conversationId: conversation.id }) };
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => {
    recoveries++;
    return recoverDeadStructuredConversation(request, {
      ...dependencies, transportAvailable: () => true, park: () => null,
      spawn: async () => { spawns++; throw new Error("a live owner must not spawn a successor"); },
    });
  };
  const request = { path: generation.path, conversationId: conversation.id,
    clientMessageId: "restart-live-owner", text: "Continue", origin: { kind: "agent" as const, role: "pipeline" } };
  const dependencies = {
    enabled: () => true, registry: () => registry, client: () => restartedClient, kick: () => {},
    idleContinuationAllowed: () => state.eligible, recover,
    republish: async (publishedKey: typeof key) => {
      republications++;
      expect(publishedKey).toEqual(key);
      expect(Object.values(registry.readOnlySnapshot().heldDeliveries)).toHaveLength(0);
      if (scenario === "unavailable") return false;
      missing = false;
      session.writerClaim = "fixture:republished";
      if (scenario === "stage-changed") state.eligible = false;
      if (scenario === "active") Object.assign(session, { turn: "running", activeTurnId: "operator-turn" });
      if (scenario === "attention") session.attentionIds = ["permission"];
      if (scenario === "no-writer") session.writerClaim = null;
      publish();
      return true;
    },
  };
  try {
    // Real recovery hands this live claim back without publishing a projection.
    expect(await recover({ path: generation.path, conversationId: conversation.id }, { registry, client: restartedClient }))
      .toMatchObject({ conversationId: conversation.id, spawned: false });
    expect(await restartedClient.readSession()).toBeNull();
    recoveries = 0;
    const result = await enqueueStructuredMessage(request, dependencies);
    expect(republications).toBe(1);
    expect(recoveries).toBe(scenario === "unavailable" ? 1 : 0);
    expect(spawns).toBe(0);
    if (reason) {
      expect(result).toMatchObject({ ok: false, status: 409, admission: "refused", error: expect.stringContaining(reason) });
      expect(Object.values(registry.readOnlySnapshot().heldDeliveries)).toHaveLength(0);
      expect(state.commands).toBe(0);
      expect(state.deliveries).toBe(0);
    } else {
      expect(result).toMatchObject({ ok: true, outcome: "delivered" });
      expect(await enqueueStructuredMessage(request, dependencies)).toMatchObject({ ok: true, outcome: "delivered", operationId: result!.operationId });
      expect(state.commands).toBe(1);
      expect(state.deliveries).toBe(1);
      const delivery = Object.values(registry.readOnlySnapshot().heldDeliveries)[0]!;
      expect(delivery.command.onlyIfIdle).toEqual({ revision: journal.readSession({ conversationId: conversation.id })!.revision,
        writerClaim: "fixture:republished" });
    }
  } finally { journal.close(); registry.close(); }
});


test.each([
  ["stage-changed", "stage eligibility changed during host recovery"],
  ["active", "turn=running"],
  ["attention", "attention=1"],
  ["failed", "host recovery failed: publication unavailable"],
  ["not-resumable", "conversation cannot be resumed"],
  ["missing-publication", "has no writer claim"],
  ["unknown-admission", "earlier continuation admission must be reconciled"],
] as const)("a restart-cut continuation preserves refusal evidence without reserving a send: %s", async (scenario, reason) => {
  const { registry, conversation, journal, session, state, client } = idleContinuationFixture();
  let recoveries = 0;
  Object.assign(session, { host: "unhosted", writerClaim: null });
  const publish = () => journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: { ...session } });
  publish();
  if (scenario === "unknown-admission") {
    const uncertain = registry.holdDelivery(conversation.id, "Continue", "restart-refused");
    registry.beginDeliveryAttempt(uncertain.id, uncertain.generationId!);
  }
  const dependencies = {
    enabled: () => true, registry: () => registry, client: () => client, kick: () => {},
    idleContinuationAllowed: () => state.eligible, republish: async () => false,
    recover: async () => {
      recoveries++;
      if (scenario === "failed") throw new Error("publication unavailable");
      if (scenario === "not-resumable") return null;
      if (scenario !== "missing-publication") Object.assign(session, { host: "hosted", writerClaim: "fixture:2" });
      if (scenario === "stage-changed") state.eligible = false;
      if (scenario === "active") Object.assign(session, { turn: "running", activeTurnId: "operator-turn" });
      if (scenario === "attention") session.attentionIds = ["permission"];
      publish();
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true } as const;
    },
  };
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      clientMessageId: "restart-refused", text: "Continue", origin: { kind: "agent", role: "pipeline" } }, dependencies);
    expect(result).toMatchObject({ ok: false, admission: "refused" });
    if (result?.ok === false) expect(result.error).toContain(reason);
    expect(recoveries).toBe(scenario === "unknown-admission" ? 0 : 1);
    expect(state.commands).toBe(0);
    expect(Object.values(registry.readOnlySnapshot().heldDeliveries)).toHaveLength(scenario === "unknown-admission" ? 1 : 0);
  } finally { journal.close(); registry.close(); }
});


test.each(["id", "path", "runtime-read", "reservation-wait"])("D4 rotated seat refuses fresh send at %s before reservation or recovery", async (boundary) => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const successor = registry.ensureConversation("codex", path.join(sandbox, `successor-${boundary}.jsonl`), null);
  const project = `delivery-seat-${boundary}`;
  const designate = (id: string, pathname: string, key: string) => {
    beginOrchestratorSeatIntent({ project, mandate: "coordinate work", clientRequestId: key, mode: "existing" });
    completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId: id, path: pathname });
  };
  designate(conversation.id, artifactPath, `seat-old-${boundary}`);
  const rotate = () => designate(successor.id, successor.generations.at(-1)!.path, `seat-next-${boundary}`);
  if (boundary === "id" || boundary === "path") rotate();
  let commands = 0;
  let recoveries = 0;
  const hold = registry.holdDeliveryOffLoop.bind(registry);
  const blocked = spyOn(registry, "holdDeliveryOffLoop").mockImplementation(async (...args) => {
    if (boundary === "reservation-wait") rotate();
    return hold(...args);
  });
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath,
      ...(boundary === "path" ? {} : { conversationId: conversation.id }),
      text: "fresh seat message", images: [], clientMessageId: `rotated-message-${boundary}`,
    }, { enabled: () => true, registry: () => registry, progress: null,
      client: () => ({ readSession: async () => {
        if (boundary === "runtime-read") rotate();
        return snapshot(conversation.id).sessions[0];
      }, command: async () => { commands += 1; throw new Error("retired recipient commanded"); } }) as unknown as RuntimeHostClient,
      recover: async () => { recoveries += 1; throw new Error("retired recipient recovered"); },
    });
    expect(result).toMatchObject({ ok: false, status: 409, successorConversationId: successor.id });
    expect(registry.readOnlySnapshot().heldDeliveries).toEqual({});
    expect(registry.conversation(conversation.id)?.supersededBy).toBeNull();
    expect(commands).toBe(0);
    expect(recoveries).toBe(0);
    expect(await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: conversation.id }))
      .toMatchObject({ deliverable: false, condition: "superseded" });
  } finally { blocked.mockRestore(); }
});


test("a send whose reservation write found the delivery record busy is refused before anything is reserved (#3782)", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  let commands = 0;
  const busy = spyOn(registry, "holdDeliveryOffLoop").mockImplementation(async () => null);
  try {
    const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
      text: "words that met a busy writer", images: [], clientMessageId: "busy-writer-message",
    }, { enabled: () => true, registry: () => registry, progress: null,
      client: () => ({ readSession: async () => snapshot(conversation.id).sessions[0],
        command: async () => { commands += 1; throw new Error("a refused send reached the host"); } }) as unknown as RuntimeHostClient,
    });
    expect(busy).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, status: 503, admission: "refused" });
    expect(registry.readOnlySnapshot().heldDeliveries).toEqual({});
    expect(commands).toBe(0);
  } finally { busy.mockRestore(); }
});


test("a message bound to a rotated seat is never re-commanded to it", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const held = registry.holdDelivery(conversation.id, "already accepted", "bound-seat-message", "text", [], null,
    { operationId: "bound-seat-operation", kind: "send", policy: "queue" });
  const successor = registry.ensureConversation("codex", path.join(sandbox, "bound-seat-successor.jsonl"), null);
  for (const [id, pathname, key] of [[conversation.id, artifactPath, "bound-seat-old"],
    [successor.id, successor.generations.at(-1)!.path, "bound-seat-next"]]) {
    beginOrchestratorSeatIntent({ project: "bound-seat", mandate: "coordinate work", clientRequestId: key!, mode: "existing" });
    completeOrchestratorSeatIntent({ project: "bound-seat", clientRequestId: key!, conversationId: id!, path: pathname! });
  }
  const runtime = snapshot(conversation.id);
  let receivedOperation: string | undefined;
  const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, text: "already accepted",
    images: [], clientMessageId: "bound-seat-message", operationId: "bound-seat-operation", policy: "queue",
  }, { enabled: () => true, registry: () => registry, progress: null, kick: () => {},
    client: () => ({ readSession: async () => runtime.sessions[0], command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      receivedOperation = command.operationId;
      return { operationId: command.operationId!, receipt: { operationId: command.operationId!, idempotencyKey: "bound-seat-message",
        conversationId: conversation.id, kind: "send", status: "queued", revision: 1, at: new Date().toISOString() } };
    } }) as unknown as RuntimeHostClient,
  });
  expect(result).toMatchObject({ ok: false, status: 409, successorConversationId: successor.id });
  expect(receivedOperation).toBeUndefined();
  expect(Object.keys(registry.readOnlySnapshot().heldDeliveries)).toEqual([held.id]);
});

test("an admitted delivery to a rotated seat never recovers its host and is withdrawn", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const held = registry.holdDelivery(conversation.id, "accepted before rotation", "rotation-recovery-message", "text", [], null,
    { operationId: "rotation-recovery-operation", kind: "send", policy: "queue" });
  const successor = registry.ensureConversation("codex", path.join(sandbox, "rotation-recovery-successor.jsonl"), null);
  for (const [id, pathname, key] of [[conversation.id, artifactPath, "rotation-recovery-old"],
    [successor.id, successor.generations.at(-1)!.path, "rotation-recovery-next"]]) {
    beginOrchestratorSeatIntent({ project: "rotation-recovery", mandate: "coordinate work", clientRequestId: key!, mode: "existing" });
    completeOrchestratorSeatIntent({ project: "rotation-recovery", clientRequestId: key!, conversationId: id!, path: pathname! });
  }
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });

  let hosted = false;
  let recoveries = 0;
  const commands: { operationId: string; idempotencyKey: string }[] = [];
  const client = {
    readSession: async () => hosted ? snapshot(conversation.id).sessions[0]! : null,
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command);
      return { operationId: command.operationId, replayed: false, receipt: {
        operationId: command.operationId, idempotencyKey: command.idempotencyKey,
        conversationId: conversation.id, kind: "send" as const, status: "queued" as const,
        queuePosition: null, at: "2026-07-29T00:00:00.000Z", revision: 1,
      } };
    },
    transitionOperation: async (operationId: string) => ({ operationId, receipt: { status: "failed", reason: "the orchestrator seat was replaced before this reached it; it was not delivered there" } }),
    operationStatus: async (operationId: string) => ({
      operationId, replayed: false, receipt: {
        operationId, idempotencyKey: "rotation-recovery-message", conversationId: conversation.id,
        kind: "send" as const, status: "queued" as const, queuePosition: null,
        at: "2026-07-29T00:00:00.000Z", revision: 1,
      },
    }),
  } as unknown as RuntimeHostClient;
  const request = {
    conversationId: conversation.id,
    path: artifactPath,
    deliveryId: held.id,
    clientMessageId: "rotation-recovery-message",
    text: "accepted before rotation",
    command: held.command,
  };
  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveries += 1;
      hosted = true;
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  } as never;

  expect(await deliverHeldStructuredMessage(request, dependencies)).toBe("failed");
  expect(recoveries).toBe(0);
  expect(commands).toHaveLength(0);
  expect(registry.readOnlySnapshot().heldDeliveries[held.id]?.state).toBe("failed");
});

test("parallel B: a hostless fork's saved first question reaches the resumed host through the normal drain", async () => {
  const { registry, conversation } = registryWithConversation("default", "claude");
  let resumed = false;
  const received: string[] = [];
  const runtime = {
    readSession: sessionReader(async () => resumed ? snapshot(conversation.id, "claude") : { ...snapshot(conversation.id, "claude"), sessions: [] }),
    operationStatus: async (operationId: string) => ({ operationId, replayed: false, receipt: { operationId,
      idempotencyKey: "fork-first-question", conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
      at: "2026-10-15T20:36:20.000Z", revision: 1 } }),
    command: async (command: { operationId: string; idempotencyKey: string; text: string }) => {
      received.push(command.text);
      return { operationId: command.operationId, replayed: false, receipt: { operationId: command.operationId,
        idempotencyKey: command.idempotencyKey, conversationId: conversation.id, kind: "send", status: "delivered", queuePosition: null,
        at: "2026-10-15T20:36:20.000Z", revision: 1 } };
    },
  } as unknown as RuntimeHostClient;
  const initial = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "fork-first-question", text: "Explain the new failure" }, {
    enabled: () => true, registry: () => registry, client: () => runtime, kick: () => {},
    recover: async () => { throw new Error("task membership temporarily busy"); },
  });
  expect(initial).toMatchObject({ ok: true, outcome: "held" });
  const reopened = new AgentRegistry(registry.filename);
  const port = { deliver: async ({ delivery, path, clientMessageId }: { delivery: HeldDelivery; path: string; clientMessageId: string }) =>
    await deliverHeldStructuredMessage({ conversationId: delivery.conversationId, runtimeConversationId: delivery.runtimeConversationId,
      path, clientMessageId, deliveryId: delivery.id, text: delivery.text, command: delivery.command }, {
      enabled: () => true, registry: () => reopened, client: () => runtime, kick: () => {},
      recover: async () => { recordStructuredOwner(reopened, conversation); resumed = true;
        return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true }; },
    }) ?? "delivery-uncertain" };
  for (let pass = 0; pass < 3; pass++) await reconcileMigrations({} as never, port, reopened);
  expect(resumed).toBe(true);
  expect(received).toEqual(["Explain the new failure"]);
  expect(reopened.pendingDeliveries(conversation.id)).toEqual([]);
  await reconcileMigrations({} as never, port, reopened);
  expect(received).toHaveLength(1);
});


test.each([["a first commit", false], ["a replay", true]] as const)("only a newly committed journal receipt grants an immediate wake: %s", async (_name, replayed) => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  const wakes: Array<boolean | undefined> = [];
  journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
    conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
    hostKind: "codex-app-server", host: "hosted", turn: "idle",
  } });
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (replayed) journal.executeOperation(command);
      return journal.executeOperation(command);
    },
  } as RuntimeHostClient;
  // A submitted flag has no authority; the journal's result decides the wake.
  const request = { path: artifactPath, conversationId: conversation.id, operationId: "receipt-wake", clientMessageId: "receipt-wake",
    text: "queued message", hasImages: false, freshAdmission: true };
  try {
    expect(await enqueueStructuredMessage(request, { enabled: () => true, registry: () => registry, client: () => client,
      kick: fresh => { wakes.push(fresh); } })).toMatchObject({ ok: true, outcome: "queued" });
    expect(wakes).toEqual(replayed ? [undefined] : [true]);
  } finally { journal.close(); }
});


test.each(["idle", "running"] as const)("operator words with no named action are admitted to a Codex conversation that is %s and never end its turn", async turn => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  const activeTurnId = turn === "running" ? "turn-live" : null;
  journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
    conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
    hostKind: "codex-app-server", host: "hosted", turn, activeTurnId, capabilities: { steer: true, inject: true },
  } });
  const client = {
    readSession: sessionReader(async () => {
      const state = snapshot(conversation.id);
      Object.assign(state.sessions[0]!, { turn, activeTurnId });
      return state;
    }),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
  } as RuntimeHostClient;
  const operationId = `spawn_message_operator-${turn}`;
  try {
    // A launch's first message, a task sent to an agent and a message to a seat all arrive this way.
    expect(await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id, operationId, clientMessageId: operationId,
      text: "synthetic first message", origin: { kind: "operator" } },
    { enabled: () => true, registry: () => registry, client: () => client, kick: () => {} })).toMatchObject({ ok: true, outcome: "queued" });
    expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
    expect(journal.effectBatch(10)[0]?.payload).toMatchObject({ policy: "queue" });
  } finally { journal.close(); }
});


test("a proven dead stage fails its held follow-up once without rearming later drains", async () => {
  const { isolatedStageRegistry, stageFollowup } = await import("./deadStageDelivery.fixture");
  setSystemTime(new Date("2026-11-01T00:00:00Z"));
  const directory = fs.mkdtempSync(path.join(sandbox, "dead-stage-"));
  const { registry, conversation } = isolatedStageRegistry(directory);
  const f = stageFollowup(registry, conversation.id);
  try {
    await f.drain();
    const failed = registry.snapshot().heldDeliveries[f.held.id]!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("stage host is gone");
    expect(failed.error).toContain("retry the stage");
    expect(failed).toMatchObject({ text: f.held.text, command: f.held.command, clientMessageId: f.held.clientMessageId });
    expect(sendReceiptFor(registry.snapshot(), f.held.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
    expect(registry.snapshot().deliveryOperationOwners[f.held.command.operationId]).toMatchObject({ terminalState: "failed", terminalDisposition: "lost" });
    for (const minutes of [1, 5, 11]) {
      setSystemTime(new Date(Date.parse(f.held.createdAt) + minutes * 60_000));
      await f.drain();
      expect(registry.snapshot().heldDeliveries[f.held.id]).toEqual(failed);
    }
    expect(f.commands()).toBe(0);
    expect(f.recoveries()).toBe(0);
  } finally { registry.close(); setSystemTime(); }
});


test.each(["live", "unknown", "unreadable", "publishing", "first-prompt", "journaled", "journal-unreadable", "reconciling", "replaced-attempt", "replaced-generation", "republished-after-read", "replaced-after-read"] as const)(
  "dead-stage refusal retains the existing deferral for %s evidence", async mode => {
    const { isolatedStageRegistry, stageFollowup } = await import("./deadStageDelivery.fixture");
    const { loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
    const { procBackend } = await import("@/lib/proc");
    setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const directory = fs.mkdtempSync(path.join(sandbox, `stage-evidence-${mode}-`));
    const { registry, conversation } = isolatedStageRegistry(directory);
    const generation = conversation.generations.at(-1)!;
    const key = { engine: conversation.engine, sessionId: generation.id };
    const entry = registry.hostEntry(key)!;
    const f = stageFollowup(registry, conversation.id);
    let identityRead: ReturnType<typeof spyOn> | undefined;
    try {
      if (mode === "live" || mode === "unknown" || mode === "unreadable") {
        registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: {
          ...captureProcessIdentity(process.pid), ...(mode === "unknown" ? { startIdentity: null } : {}) } } });
        if (mode === "unreadable") identityRead = spyOn(procBackend, "processIdentity").mockReturnValue(null);
      }
      if (mode === "publishing") registry.upsert({ ...entry, status: "starting", pendingAction: "spawn",
        structuredHost: { ...entry.structuredHost!, process: null } });
      if (mode === "first-prompt") {
        registry.recordDeliveryOutcome(f.held.id, "failed", "replaced fixture operation", "lost");
        f.held = registry.holdDelivery(conversation.id, "Stage initial work", "stage-initial-key", "text", [], null,
          { operationId: "spawn_message_stage-fixture-launch", kind: "send", policy: "queue", turnId: null });
      }
      if (mode === "journaled") f.client.operationStatus = async () => ({ operationId: f.held.command.operationId,
        receipt: { status: "delivering" } } as never);
      if (mode === "journal-unreadable") f.client.operationStatus = async () => { throw new Error("journal unavailable"); };
      if (mode === "republished-after-read" || mode === "replaced-after-read") f.client.operationStatus = async () => {
        if (mode === "republished-after-read") registry.upsert({ ...entry, structuredHost: {
          ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
        else {
          const pipelines = loadPipelines();
          pipelines.find(row => row.id === "dead-stage-fixture")!.runs[0]!.attempts[0]!.conversationId = "conversation_replaced";
          savePipelines(pipelines);
        }
        return null;
      };
      if (mode === "replaced-attempt" || mode === "replaced-generation") {
        const pipelines = loadPipelines();
        const attempt = pipelines.find(row => row.id === "dead-stage-fixture")!.runs[0]!.attempts[0]!;
        if (mode === "replaced-attempt") attempt.conversationId = "conversation_other-stage";
        else attempt.sessionId = "replacement-generation";
        savePipelines(pipelines);
      }
      const result = await deliverHeldStructuredMessage({ conversationId: conversation.id, path: generation.path,
        deliveryId: f.held.id, clientMessageId: f.held.clientMessageId!, text: f.held.text, command: f.held.command,
        reconcileUncertain: mode === "reconciling" }, f.dependencies);
      expect(typeof result === "object" && result?.outcome === "rejected").toBe(false);
      if (["journaled", "journal-unreadable"].includes(mode)) expect(result).toBe("delivery-uncertain");
      expect(f.commands()).toBe(0);
      expect(registry.snapshot().heldDeliveries[f.held.id]!.state).toBe("assigned");
    } finally { identityRead?.mockRestore(); registry.close(); setSystemTime(); }
  });


test.each(["waiting-turn", "requested", "preparing"] as const)("a Codex send held behind a running turn explains the boundary in its immediate answer (%s)", async phase => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const generation = conversation.generations.at(-1)!;
  const entry = registry.readOnlySnapshot().entries[`codex:${generation.id}`]!;
  registry.upsert({ ...entry, status: "live", structuredHost: { ...entry.structuredHost!, activeTurnRef: "working-turn" } });
  registry.commitMigrationIntent({ engine: "codex", targetId: "target", origin: "manual", requestId: "busy-switch",
    expectedRevision: registry.engineRouting("codex").revision });
  registry.setConversationMigration(conversation.id, { ...registry.conversation(conversation.id)!.migration!, phase });
  const state = snapshot(conversation.id);
  state.sessions[0]!.turn = "running";
  state.sessions[0]!.activeTurnId = "working-turn";
  const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    text: "new requirement", hasImages: false, clientMessageId: "busy-switch-message" }, {
    enabled: () => true, registry: () => registry,
    client: () => ({ readSession: sessionReader(async () => state) } as RuntimeHostClient),
    kick: () => {}, requestMigrationTick: () => {},
  });
  expect(result).toMatchObject({ ok: true, outcome: "held", waitReason: phase === "waiting-turn" ? "switch-after-turn" : "switching-accounts",
    detail: expect.stringContaining("current turn ends"), deadlineAt: expect.any(String) });
});

/* A busy Claude agent outlived the Viewer that owned its stdio
   across a release. Its row still named that gone Viewer as claim owner and a
   running engine as its process, so recovery handed it back as live, and the
   send was accepted and then failed in a tenth of a second as `dead-host`.
   The send now stops the orphan through the fenced ladder and resumes it. The
   only processes here are children this test started. */
test("a send to a host whose owner process is gone resumes it instead of failing as dead-host", async () => {
  const { spawn } = await import("node:child_process");
  const { ownFixtureTree, stopFixtureTree } = await import("@/lib/testing/fixtureProcess");
  const { processIdentityStatus } = await import("@/lib/processIdentity");
  const child = () => ownFixtureTree(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
  const engine = child();
  const ended = child();
  const owner = captureProcessIdentity(ended.pid!);
  await stopFixtureTree(ended);
  const engineIdentity = captureProcessIdentity(engine.pid!);
  const cwd = fs.mkdtempSync(path.join(sandbox, "orphan-send-"));
  const sessionId = "22222222-2222-\x34222-8222-222222222222";
  const orphanPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.writeFileSync(orphanPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("claude", orphanPath, "default");
  registry.upsert({
    key: { engine: "claude", sessionId }, artifactPath: orphanPath, cwd, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd }), status: "idle", host: null, claimEpoch: 1,
    claimOwner: `structured-host:${JSON.stringify(owner)}`, pendingAction: null,
    structuredHost: { kind: "claude-broker", endpoint: "stdio:orphaned", process: engineIdentity, eventCursor: 3,
      protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
  });
  let resumed = false;
  const commands: string[] = [];
  const session = () => {
    const state = snapshot(conversation.id, "claude");
    state.sessions[0] = { ...state.sessions[0]!, sessionKey: { engine: "claude", sessionId }, artifactPath: orphanPath,
      host: resumed ? "hosted" : "dead" };
    return state;
  };
  const receipt = (operationId: string, idempotencyKey: string) => ({
    operationId, replayed: false,
    receipt: { operationId, idempotencyKey, conversationId: conversation.id, kind: "send" as const,
      status: resumed ? "queued" as const : "rejected" as const, reason: resumed ? null : "dead-host",
      queuePosition: resumed ? 1 : null, at: "2026-07-13T00:00:01.000Z", revision: 1 },
  });
  const results = new Map<string, ReturnType<typeof receipt>>();
  const client = {
    readSession: sessionReader(async () => session()),
    command: async (command: { operationId: string; idempotencyKey: string }) => {
      commands.push(command.operationId);
      const result = receipt(command.operationId, command.idempotencyKey);
      results.set(command.operationId, result);
      return result;
    },
    operationStatus: async (id: string) => results.get(id) ?? null,
  } as unknown as RuntimeHostClient;
  try {
    expect(await conversationDeliverabilityFromRecord(registry.snapshot(), { conversationId: conversation.id }))
      .toMatchObject({ deliverable: false, condition: "orphaned" });
    const result = await enqueueStructuredMessage({
      path: orphanPath, conversationId: conversation.id, clientMessageId: "orphan-send-one",
      text: "the merge gate finished", hasImages: false,
    }, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
      recover: (request: Parameters<typeof recoverDeadStructuredConversation>[0]) => recoverDeadStructuredConversation(request, {
        registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
        orphanStop: { graceMs: 200, deadlineMs: 3_000 },
        resolveAccount: () => ({ engine: "claude", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
        spawn: async input => {
          resumed = true;
          return { ok: true, target: null, path: orphanPath, launchId: input.receipt.launchId, conversationId: conversation.id,
            launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
        },
      }),
    } as never);
    expect(result).toMatchObject({ ok: true, structured: true, spawned: true, outcome: "queued" });
    expect(commands).toHaveLength(1);
    expect(processIdentityStatus(engineIdentity)).toBe("dead");
  } finally {
    registry.close();
    await stopFixtureTree(engine);
  }
});
