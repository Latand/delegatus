import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

import { afterAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import type { AccountContext } from "@/lib/accounts/contracts";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { registryHostEvidence } from "@/lib/lifecycle/owners";
import { livenessProbe } from "@/lib/agent/accountLiveness";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { AgentRegistry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { RuntimeJournal } from "@/runtime-host/journal";

import { UNKNOWN_RESET_RECHECK_MS } from "./accountPark";
import type { RuntimeHostClient } from "./client";
import { reconcileDeadStructuredRegistryHost, stopOrphanedStructuredHost, stopTerminalStructuredOrphan } from "./registry";
import { recoverDeadStructuredConversation, StructuredOrphanGraceError, StructuredRecoveryHeldForUpdateError, StructuredResumeUnpublishedError } from "./structuredRecovery";
import { ORPHANED_HOST_IN_FLIGHT_GRACE_MS } from "./orphanedHost";
import { FileRuntimeEventStore } from "./eventStore";
import type { RuntimeEvent } from "./engineHost";
import { interruptionObligationDirectory, readInterruptionObligations } from "./interruptionObligations";
import { dispatchStructuredControl } from "./structuredControls";
import { materializeStructuredHostAccess, structuredHostAccessPolicy, structuredResumeSessionId } from "./structuredSpawn";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { statePath } from "@/lib/configDir";
import { trackAccountLeases } from "@/lib/accounts/accountMutation.contention.fixture";
import { buildPipeline, loadPipelines, savePipelines, withPipelineMutation } from "@/lib/pipelines/store";
import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { cpuPriorityFromEnv, readCpuPriority } from "./cpuPriority";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { CodexAppServerHost } from "./codexAppServerHost";
import { FakeEngineHost, createFakeDeliveryLedger } from "./fixtures/fakeEngineHost";
import { bindStructuredDeliveryQueue, hasStructuredDeliveryHost, publishStructuredDeliveryHost, structuredDeliveryHostForConversation } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { ownFixtureTree, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { projectHostedRestart, runtimeJournalClient, waitFor } from "./startupRecipient.fixture";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-recovery-"));
/* Publish-readiness now reads the limits cache out of the viewer state dir, so
   this suite pins that dir inside its own sandbox: no test here may read or
   write the state directory the running viewer owns. */
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const reconnectPolicies = [
  { name: "legacy full", readOnly: false },
  { name: "loaded full", sandboxMode: "full", loaded: true },
  { name: "migrated restricted", sandboxMode: "restricted", migrated: true },
  { name: "restricted handoff", sandboxMode: "restricted", handoff: true },
  { name: "retained reviewer", sandboxMode: "restricted", reviewer: "auto_review", approval: "on-request" },
  { name: "changed reviewer", sandboxMode: "full", reviewer: "user", approval: "on-request", drift: "reviewer", refusal: "access settings could not be verified" },
  { name: "invalid approval", approval: "invalid", refusal: "original access settings are missing or invalid" },
  { name: "explicit full", sandboxMode: "full", approval: "on-request", generationProfile: true },
  { name: "legacy workspace-write", sandboxMode: "restricted", raw: true, approval: "untrusted" },
  { name: "legacy read-only", readOnly: true, raw: true, approval: "on-request" },
  { name: "scan-only observed profile", scanOnly: true, generationProfile: true, refusal: "original access settings are missing or invalid" },
  { name: "named read-only with one legacy root", readOnly: true, oneRoot: true },
  { name: "named workspace-write with paginated replay", sandboxMode: "restricted", paginated: true, approval: "on-request" },
  { name: "already-loaded named profile", sandboxMode: "restricted", loaded: true },
  { name: "missing authorization", missing: true, refusal: "original access settings are missing or invalid" },
  { name: "missing native configuration", drift: "missing-config", refusal: "access settings could not be verified" },
  { name: "unsupported native load-state proof", drift: "unsupported-load-state", refusal: "thread load state could not be verified" },
  { name: "missing native policy", drift: "missing", refusal: "access settings could not be verified" },
  { name: "approval drift", loaded: true, drift: "approval", refusal: "access settings could not be verified" },
  { name: "wider sandbox", sandboxMode: "restricted", drift: "widened", refusal: "access settings could not be verified" },
  { name: "changed writable roots", sandboxMode: "restricted", drift: "roots", refusal: "access settings could not be verified" },
  { name: "malformed writable roots", sandboxMode: "restricted", drift: "malformed-roots", refusal: "access settings could not be verified" },
  { name: "changed named profile", sandboxMode: "restricted", drift: "profile", refusal: "access settings could not be verified" },
  { name: "merged named profile override", sandboxMode: "restricted", drift: "config", refusal: "access settings could not be verified" },
] satisfies Array<{
  name: string; sandboxMode?: "full" | "restricted"; readOnly?: boolean; raw?: boolean; approval?: string;
  oneRoot?: boolean; paginated?: boolean; loaded?: boolean; missing?: boolean; scanOnly?: boolean;
  migrated?: boolean; reviewer?: string; handoff?: boolean;
  generationProfile?: boolean; drift?: string; refusal?: string;
}>;

for (const [index, scenario] of reconnectPolicies.entries()) test.skipIf(process.platform === "win32")(`queued send verifies retained Codex access (${scenario.name})`, async () => {
  loadPipelines();
  const cwd = fs.mkdtempSync(path.join(sandbox, "policy-"));
  const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-"));
  const socket = path.join(socketDirectory, "rpc.sock");
  const sessionId = `aaaaaaaa-aaaa-0aaa-0aaa-${index.toString(16).padStart(12, "a")}`;
  const key = { engine: "codex" as const, sessionId };
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  const writeLog = path.join(cwd, "resume.jsonl");
  const descriptor = path.join(cwd, "engine.json");
  fs.writeFileSync(artifactPath, "");
  fs.writeFileSync(writeLog, "");
  const profile = scenario.scanOnly ? emptyLaunchProfile({ cwd, title: "Observed Codex thread" }) : emptyLaunchProfile({ cwd,
    title: "Authorized Codex recovery fixture", allowSubagents: !!scenario.reviewer, ownerRelayHandoffOnly: scenario.handoff,
    sandbox: scenario.sandboxMode ?? null, readOnly: scenario.readOnly ?? false, permissionMode: scenario.approval ?? null });
  const approvalPolicy = scenario.approval ?? "never";
  const access = materializeStructuredHostAccess(structuredHostAccessPolicy(profile), { NODE_ENV: "test" }, null, cwd);
  const permission = scenario.raw ? undefined : access.codex.permissionProfile;
  const flags = access.codex.permissionProfileConfig && !scenario.raw
    ? Bun.TOML.parse(access.codex.permissionProfileConfig) as Record<string, unknown> : {};
  const named = permission ? flags.permissions as Record<string, { extends: string; filesystem: Record<string, string> }> : {};
  if (permission && scenario.oneRoot) delete named[permission]!.filesystem[access.env.LLV_EVIDENCE_DIR!];
  const nativeNamed = permission && named[permission] ? { ...named[permission]!,
    description: null, workspace_roots: null, network: null, credentials: null,
    filesystem: { ...named[permission]!.filesystem, glob_scan_max_depth: null } } : null;
  const parent = permission ? named[permission]!.extends : undefined;
  const roots = permission ? Object.keys(named[permission]!.filesystem).sort() : [];
  const sandboxMode = scenario.raw && scenario.readOnly ? "read-only" : access.codex.sandbox;
  const projectedSandbox = permission || sandboxMode === "workspace-write"
    ? { type: "workspaceWrite", networkAccess: false, writableRoots: roots, excludeTmpdirEnvVar: !!scenario.oneRoot, excludeSlashTmp: parent === ":read-only" }
    : sandboxMode === "read-only" ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };
  const selection = permission ? { permissions: permission, approvalPolicy } : { sandbox: sandboxMode, approvalPolicy };
  const approvalsReviewer = scenario.reviewer ?? "user";
  const effective = { approvalPolicy, approvalsReviewer, sandbox: projectedSandbox, cwd, runtimeWorkspaceRoots: [cwd],
    activePermissionProfile: permission ? { id: permission, extends: parent } : null };
  const driftByScenario: Record<string, Record<string, unknown>> = {
    missing: { sandbox: null },
    reviewer: { approvalsReviewer: "auto_review" },
    approval: { approvalPolicy: "on-request" },
    widened: { sandbox: { type: "dangerFullAccess" } },
    roots: { sandbox: { ...projectedSandbox, writableRoots: [path.join(cwd, "extra"), ...roots] } },
    "malformed-roots": { sandbox: { ...projectedSandbox, writableRoots: [...roots, { toString: null }] } },
    profile: { activePermissionProfile: { id: "other", extends: parent } },
  };
  const responseDrift = driftByScenario[scenario.drift ?? ""];
  const defaultSandbox = scenario.scanOnly ? { type: "dangerFullAccess" }
    : projectedSandbox.type === "dangerFullAccess" ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };
  fs.writeFileSync(descriptor, JSON.stringify({
    socket, threadId: sessionId, transcriptPath: artifactPath, recipient: true,
    policy: { ...scenario, loaded: scenario.loaded ?? false, selection, effective, responseDrift,
      defaults: { ...effective, approvalPolicy: approvalPolicy === "never" ? "on-request" : "never", sandbox: defaultSandbox },
      configRead: { layers: [{ name: { type: "sessionFlags" }, config: { ...flags, approvals_reviewer: approvalsReviewer,
        ...(permission ? { default_permissions: permission } : {}) } }],
        config: { permissions: scenario.drift === "config" ? { [permission!]: { ...named[permission!], network: { enabled: true } } }
          : nativeNamed ? { [permission!]: nativeNamed } : named } },
    },
  }));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const launchReceipt = scenario.missing || scenario.scanOnly || scenario.migrated ? null : registry.beginSpawn("codex", cwd, profile);
  const conversation = scenario.generationProfile
    ? registry.ensureForkedConversation("codex", artifactPath, "default", profile)
    : registry.ensureConversation("codex", artifactPath, "default");
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = { ...runtimeJournalClient(journal), producerCursor: async () => 0 };
  const child = ownFixtureTree(spawn(process.execPath, [path.join(import.meta.dir, "fixtures/codexCallbackProcess.ts"),
    "engine-socket", cwd, writeLog, descriptor], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const owner = await new Promise<{ endpoint: string; process: ReturnType<typeof captureProcessIdentity> }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("policy fixture listener did not start")), 5_000);
      let output = "";
      child.stdout!.on("data", chunk => {
        output += String(chunk);
        if (!output.includes("\n")) return;
        clearTimeout(timer);
        resolve(JSON.parse(output.split("\n")[0]!));
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("policy fixture listener exited")); });
    });
    registry.upsert({ key, artifactPath, cwd, accountId: "default", status: "idle", host: null, claimEpoch: 2,
      ...(scenario.missing || scenario.generationProfile ? {} : { launchProfile: profile }),
      structuredHostOperationId: scenario.migrated ? "migration" : launchReceipt?.launchId ?? null,
      claimOwner: null, pendingAction: null, structuredHost: { kind: "codex-app-server", ...owner, eventCursor: 0,
        protocolVersion: "0.162.1", writerClaimEpoch: 2, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
    projectHostedRestart(journal, "codex", conversation.id, sessionId, cwd, artifactPath, "idle", "dead");
    let lastRecovery: Pick<NonNullable<Awaited<ReturnType<typeof recoverDeadStructuredConversation>>>, "spawned" | "reconnected"> | string | null = null;
    const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => recoverDeadStructuredConversation(request, {
      ...dependencies, transportAvailable: () => true, park: () => null,
      resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
      spawn: async () => { throw new Error("policy fixture must reconnect the original native process"); },
    }).then(result => {
      lastRecovery = result && { spawned: result.spawned, reconnected: result.reconnected };
      return result;
    }, error => {
      lastRecovery = error instanceof Error ? error.message : String(error);
      throw error;
    });
    await bindStructuredDeliveryQueue([], { registry, client, recover,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
    const request = { path: artifactPath, operationId: "policy-send", clientMessageId: "policy-send",
      conversationId: conversation.id, text: "preserve the launch policy", policy: "queue" as const };
    const send = () => enqueueStructuredMessage(request, {
      enabled: () => true, registry: () => registry, client: () => client, recover, requestMigrationTick: () => {},
    });
    const outcome = await send();
    if (!outcome) throw new Error("the structured path did not answer the queued send");
    await kickStructuredDeliveryQueue();
    const resumes = fs.readFileSync(writeLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (scenario.refusal) {
      expect(outcome, JSON.stringify(lastRecovery)).toMatchObject({ ok: false, outcome: "failed", error: expect.stringContaining(scenario.refusal) });
      expect(registry.startupHostSnapshot(key).entries[sessionKeyId(key)]?.claimOwner).toBeNull();
      expect(hasStructuredDeliveryHost(key)).toBeFalse();
      expect(processIdentityStatus(owner.process)).toBe("alive");
      expect(await send()).toMatchObject({ ok: false, outcome: "failed", error: expect.stringContaining(scenario.refusal) });
      await kickStructuredDeliveryQueue();
      expect(journal.operationResult(outcome.operationId ?? request.operationId)).toBeNull();
      expect(fs.readFileSync(artifactPath, "utf8")).toBe("");
      const blockedBeforeResume = scenario.missing || scenario.scanOnly || scenario.approval === "invalid"
        || ["config", "missing-config", "unsupported-load-state"].includes(scenario.drift ?? "");
      expect(resumes).toHaveLength(blockedBeforeResume ? 0 : 1);
    } else {
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
      expect(resumes).toHaveLength(scenario.paginated ? 2 : 1);
      for (const params of resumes) {
        if (scenario.loaded) expect(Object.keys(params).sort()).toEqual(["config", "threadId"]);
        else expect(params).toMatchObject({ threadId: sessionId, cwd, approvalsReviewer, ...selection });
      }
      if (scenario.paginated) expect(resumes[1]?.excludeTurns).toBeTrue();
      expect(hasStructuredDeliveryHost(key), JSON.stringify({ outcome, lastRecovery })).toBeTrue();
      expect(journal.readSession({ conversationId: conversation.id })).toMatchObject({
        host: "hosted", sessionKey: key, writerClaim: expect.any(String),
      });
      expect(registry.deliveryAdmissionForKey(conversation.id, request.clientMessageId)).toMatchObject({ outcome: "admitted" });
      const operationId = outcome.operationId ?? request.operationId;
      await waitFor(() => journal.operationResult(operationId)?.receipt.status === "delivered", 2000);
      expect(fs.readFileSync(artifactPath, "utf8").trim().split("\n")).toHaveLength(1);
    }
  } finally {
    const host = structuredDeliveryHostForConversation(conversation.id);
    if (host instanceof CodexAppServerHost) host.detachForViewerRestart();
    await bindStructuredDeliveryQueue([], { client: null });
    await stopFixtureTree(child);
    journal.close();
    registry.close();
    access.cleanup();
    fs.rmSync(socketDirectory, { recursive: true, force: true });
  }
}, 45_000);

for (const mode of ["startup", "foreground"] as const)
for (const scenario of ["released", "delegated", "stale-owner", "foreign-owner", "failed-attachment", "revoked", "pipeline-busy", "pipeline-changed", "pipeline-unrelated",
  "claim-owner-replaced", "claim-epoch-replaced", "claim-writer-replaced"] as const) test.skipIf(process.platform === "win32")(`${mode} recovery reconnects a verified live native host without spawning a successor (${scenario})`, async () => {
  loadPipelines();
  const cwd = fs.mkdtempSync(path.join(sandbox, "native-reconnect-"));
  const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rpc-"));
  fs.chmodSync(socketDirectory, 0o700);
  const socketPath = path.join(socketDirectory, "rpc.sock");
  const server = net.createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  fs.chmodSync(socketPath, 0o600);
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const key = { engine: "codex" as const, sessionId };
  const launchProfile = emptyLaunchProfile({ cwd, readOnly: false, title: "Retained Codex recovery fixture",
    omitSkillsInstructions: scenario === "delegated" });
  const launchReceipt = registry.beginSpawn("codex", cwd, launchProfile);
  const identity = captureProcessIdentity(process.pid);
  const endpoint = `codex-unix:${socketPath}`;
  registry.upsert({ key, artifactPath, cwd, accountId: "default", launchProfile,
    structuredHostOperationId: launchReceipt.launchId,
    status: "idle", host: null, claimEpoch: 2, claimOwner: null, pendingAction: null,
    structuredHost: { kind: "codex-app-server", endpoint, process: identity, eventCursor: 73,
      protocolVersion: "fixture", writerClaimEpoch: 2, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
  const foreign = scenario === "foreign-owner" || scenario === "stale-owner"
    ? ownFixtureTree(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })) : null;
  if (foreign?.pid) {
    expect(registry.claimStructuredHost(key, captureProcessIdentity(foreign.pid), {
      allowUnhosted: true, reconnectCodex: { endpoint, process: identity },
    })).not.toBeNull();
  }
  const originalClaim = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.claimOwner;
  if (scenario === "stale-owner" && foreign) await stopFixtureTree(foreign);
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const retainedReceiptCount = Object.keys(registry.readOnlySnapshot().receipts).length;
  const client = {
    append: async (event: Parameters<RuntimeJournal["append"]>[0]) => journal.append(event),
    producerCursor: async () => 0,
    snapshot: async () => journal.snapshot(),
    effectBatch: async (kinds: string[], after: number) => journal.effectBatch(100, kinds, after),
    operationStatus: async (id: string) => journal.operationResult(id),
    transitionOperation: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => journal.transitionOperation(...args),
  } as unknown as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), {
    health: async () => ({ status: "idle" as const, sessionKey: sessionId, endpoint, pid: identity.pid,
      processStartIdentity: identity.startIdentity, eventCursor: 73, protocolVersion: "fixture",
      activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
    setWriterFence: () => {}, onStateChange: () => () => {},
    detachForViewerRestart: () => true,
  });
  let authorized = true;
  const adopt = spyOn(CodexAppServerHost, "adopt").mockResolvedValue(host as never);
  if (scenario === "failed-attachment") adopt.mockRejectedValue(new Error("native attachment refused"));
  if (scenario === "revoked") adopt.mockImplementation(async () => { authorized = false; return host as never; });
  let changedPipelineId: string | undefined;
  if (scenario === "pipeline-changed" || scenario === "pipeline-unrelated") adopt.mockImplementation(async () => {
    await Promise.resolve();
    const pipeline = buildPipeline({ id: `reconnect-evidence-${sessionId}`, task: "synthetic reconnect evidence", project: "fixture", repoDir: cwd,
      stages: [{ id: "build", kind: "run", prompt: "build", next: null,
        effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
      srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" });
    if (scenario === "pipeline-changed") pipeline.runs[0]!.attempts.push({
      n: 1, state: "running", conversationId: conversation.id, flowId: null, launchId: null, sessionId: null, agentPath: null, paneId: null,
      startedAt: pipeline.createdAt, completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null,
      effectiveRole: pipeline.stages[0]!.effectiveRole,
    });
    changedPipelineId = pipeline.id;
    savePipelines([...loadPipelines(), pipeline]);
    return host as never;
  });
  let spawned = 0;
  const leaseEntered = Promise.withResolvers<void>();
  const releaseLease = Promise.withResolvers<void>();
  let heldLease: Promise<unknown> | undefined;
  const write = registry.deliveryWriteOrBusy.bind(registry);
  let replacement: ReturnType<AgentRegistry["startupHostSnapshot"]>["entries"][string] | undefined;
  const admission = spyOn(registry, "deliveryWriteOrBusy").mockImplementation(async (correlation, mutate) => {
    const result = await write(correlation, mutate);
    if (correlation.label === "registry.reconnect-startup-host" && scenario.startsWith("claim-")) {
      const current = registry.startupHostSnapshot(key).entries[`codex:${sessionId}`]!;
      replacement = { ...current,
        claimOwner: scenario === "claim-owner-replaced" ? "replacement-owner" : current.claimOwner,
        claimEpoch: current.claimEpoch + (scenario === "claim-epoch-replaced" ? 1 : 0),
        structuredHost: { ...current.structuredHost!, writerClaimEpoch: current.structuredHost!.writerClaimEpoch
          + (scenario === "claim-writer-replaced" ? 1 : 0) },
      };
      registry.upsert(replacement);
      replacement = registry.startupHostSnapshot(key).entries[`codex:${sessionId}`];
    }
    return result;
  });
  try {
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
    if (scenario === "pipeline-busy") {
      heldLease = withPipelineMutation(async () => { leaseEntered.resolve(); await releaseLease.promise; });
      await leaseEntered.promise;
    }
    const pending = recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id,
      ...(mode === "startup" ? { reconnectLiveHost: true } : {}),
      admissionGuard: () => { if (!authorized) throw new Error("reconnect authority revoked"); } }, { registry, client, transportAvailable: () => true, park: () => null,
      resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
      spawn: async () => { spawned += 1; throw new Error("a live reconnect must not spawn"); } });
    if (scenario === "pipeline-busy") {
      for (let attempt = 0; attempt < 100 && !stateLockWaitsInFlight().some(wait => wait.callSite === "pipelines.startup-admission"); attempt += 1) await Bun.sleep(5);
      expect(adopt).not.toHaveBeenCalled();
      expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.claimOwner).toBe(originalClaim);
      releaseLease.resolve();
      await heldLease;
    }
    if (scenario === "failed-attachment" || scenario === "revoked" || scenario === "pipeline-changed") {
      await expect(pending).rejects.toThrow(scenario === "pipeline-changed" ? "recipient pipeline authority changed" : scenario === "revoked" ? "reconnect authority revoked" : "native attachment refused");
      expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.claimOwner).toBeNull();
      expect(spawned).toBe(0);
      expect(hasStructuredDeliveryHost(key)).toBeFalse();
      return;
    }
    if (scenario.startsWith("claim-")) {
      await expect(pending).rejects.toThrow("superseded");
      expect(adopt).not.toHaveBeenCalled();
      expect(spawned).toBe(0);
      expect(ledger.writes).toEqual([]);
      expect(hasStructuredDeliveryHost(key)).toBe(false);
      expect(registry.startupHostSnapshot(key).entries[`codex:${sessionId}`]).toEqual(replacement!);
      return;
    }
    const result = await pending;
    expect(result?.spawned).toBeFalse();
    if (scenario === "foreign-owner") {
      expect(adopt).not.toHaveBeenCalled();
      expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.claimOwner).toBe(originalClaim);
      expect(hasStructuredDeliveryHost(key)).toBeFalse();
      expect(spawned).toBe(0);
      return;
    }
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(result?.reconnected).toBeTrue();
    expect(adopt.mock.calls[0]?.[1].socketOwner).toMatchObject({ endpoint, process: identity });
    expect(adopt.mock.calls[0]?.[1].initialEventCursor).toBe(73);
    expect(adopt.mock.calls[0]?.[1].omitSkillsInstructions === true).toBe(scenario === "delegated");
    expect(await adopt.mock.calls[0]?.[1].readProtocolVersion?.("unused", { NODE_ENV: "test" })).toBe("fixture");
    expect(hasStructuredDeliveryHost(key)).toBeTrue();
    expect(spawned).toBe(0);
    expect(Object.keys(registry.readOnlySnapshot().receipts)).toHaveLength(retainedReceiptCount);
    journal.executeOperation({ kind: "send", operationId: "native-live-send", idempotencyKey: "native-live-send",
      conversationId: conversation.id, text: "reach the live native listener", policy: "queue" });
    await kickStructuredDeliveryQueue();
    expect(ledger.writes).toHaveLength(1);
  } finally {
    if (changedPipelineId) savePipelines(loadPipelines().filter(pipeline => pipeline.id !== changedPipelineId));
    releaseLease.resolve(); await heldLease;
    adopt.mockRestore();
    admission.mockRestore();
    await bindStructuredDeliveryQueue([], { client: null });
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(socketDirectory, { recursive: true, force: true });
    if (foreign) await stopFixtureTree(foreign);
    journal.close(); registry.close();
  }
});

test("recovery authorization waits outside admission and a racing revocation reserves nothing", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, sessionId);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  registry.upsert({ key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "dead", host: null, structuredHost: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null });
  let enter!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const slow = new Promise<void>(resolve => { release = resolve; });
  let revoked = false, spawns = 0;
  let leaseHeldDuringProbe = false;
  const leases = trackAccountLeases();
  const recovery = recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id,
    authorityGuard: () => { if (revoked) throw new Error("authority changed"); },
  }, { registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
    ownership: { operationId: "authorization-race", revision: 1, owns: async () => true, releaseHost: async () => true,
      authorizeAccount: async () => {
        leaseHeldDuringProbe = fs.existsSync(statePath("account-selection.lock"));
        enter();
        await slow;
      } },
    spawn: async () => { spawns++; throw new Error("unexpected spawn"); },
  }).then(() => null, error => error as Error);
  try {
    await ready;
    await withAccountMutationLockAsync(() => { revoked = true; }, { waitMs: 100 });
    release();
    expect((await recovery)?.message).toBe("authority changed");
    expect(leaseHeldDuringProbe).toBe(false);
    expect(spawns).toBe(0);
    expect(Object.keys(registry.readOnlySnapshot().receipts)).toHaveLength(0);
  } finally {
    revoked = true; release(); await recovery; leases.stop(); registry.close();
    console.info(JSON.stringify({ measurement: "recovery authorization", maxHoldMs: Math.max(0, ...leases.holds) }));
  }
});

const resumeOutcomes = ["settled", "unsettled", "retained host", "authority refusal", "startup", "restart-check", "same text"] as const;
test.each([...resumeOutcomes])("an immediate resume error with %s evidence retains its recovery meaning", async evidence => {
  const sessionId = ["54530000", "0000", "4000", "8000", String(resumeOutcomes.indexOf(evidence) + 1).padStart(12, "0")].join("-");
  const cwd = path.join(sandbox, `terminal-resume-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const entry = { key: { engine: "codex" as const, sessionId }, artifactPath, cwd, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "dead" as const, host: null, structuredHost: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null };
  registry.upsert(entry);
  const busy = "recipient interruption evidence is unavailable or incomplete (journal lock busy)";
  const original = evidence === "authority refusal" ? new DeliveryAdmissionRefusedError("seat-rotated")
    : evidence === "startup" || evidence === "restart-check" ? new StructuredRecoveryHeldForUpdateError(busy, { waitReason: evidence })
    : new Error(evidence === "same text" ? busy : "No conversation found with session ID");
  let attempts = 0;
  const error = await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
    registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
    spawn: async input => {
      attempts += 1;
      if (evidence !== "unsettled") registry.failSpawn(input.receipt.launchId, original.message);
      if (evidence === "retained host") registry.upsert({ ...entry, status: "idle", claimOwner: "structured-host:retained",
        structuredHost: { kind: "codex-app-server", endpoint: "stdio:retained", process: { pid: process.pid, startIdentity: null },
          eventCursor: 0, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
      throw original;
    }, requestDeliveryDrain: () => {},
  }).then(() => null, (error: unknown) => error);
  expect(attempts).toBe(1);
  if (evidence === "settled" || evidence === "same text") {
    expect(error).toBeInstanceOf(StructuredResumeUnpublishedError);
    expect((error as Error).message).toBe(original.message);
  } else expect(error).toBe(original);
  registry.close();
});

test.each(["account resolution", "spawn reservation"] as const)("a seat admission revoked during %s spawns no recovery host", async phase => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `seat-admission-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  registry.upsert({ key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "dead", host: null, structuredHost: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null });
  let admitted = true;
  let spawns = 0;
  const reserve = registry.beginSpawnRequestAsync.bind(registry);
  registry.beginSpawnRequestAsync = async request => {
    const result = await reserve(request);
    if (phase === "spawn reservation") admitted = false;
    return result;
  };
  const guard = () => { if (!admitted) throw new DeliveryAdmissionRefusedError("seat-rotated"); };
  const recovery = recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id,
    admissionGuard: guard, authorityGuard: guard,
  }, { registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
    resolveAccount: () => { if (phase === "account resolution") admitted = false;
      return { engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }; },
    spawn: async input => { spawns += 1; return { ok: true, target: null, path: artifactPath,
      launchId: input.receipt.launchId, conversationId: conversation.id, launched: true, retrySafe: false,
      initialMessage: "delivered", state: "settled" }; }, requestDeliveryDrain: () => {},
  });
  await expect(recovery).rejects.toBeInstanceOf(DeliveryAdmissionRefusedError);
  expect(spawns).toBe(0);
  const receipts = Object.values(registry.readOnlySnapshot().receipts);
  expect(receipts).toHaveLength(phase === "account resolution" ? 0 : 1);
  if (phase === "spawn reservation") expect(receipts[0]?.state).toBe("failed");
});

test("dead-host reconciliation preserves a replacement spawn staged after observation", () => {
  const sessionId = crypto.randomUUID();
  const directory = path.join(sandbox, `dead-host-reconciliation-race-${sessionId}`);
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:dead-wrapper",
      process: { pid: 2_000_000_000, startIdentity: "dead-wrapper" },
      eventCursor: 17,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: "structured-host:stale-viewer",
    pendingAction: null,
  });

  const terminate = registry.terminateInactiveStructuredHost.bind(registry);
  registry.terminateInactiveStructuredHost = ((...args: Parameters<AgentRegistry["terminateInactiveStructuredHost"]>) => {
    const observed = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
    registry.upsert({
      ...observed,
      status: "unhosted",
      structuredHost: {
        ...observed.structuredHost!,
        endpoint: "stdio:replacement-staging",
        process: null,
        writerClaimEpoch: 5,
      },
      claimEpoch: 5,
      claimOwner: null,
      pendingAction: "spawn",
    });
    return terminate(...args);
  }) as AgentRegistry["terminateInactiveStructuredHost"];

  expect(reconcileDeadStructuredRegistryHost(registry, conversation.id, key)).toBeFalse();
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "unhosted",
    claimEpoch: 5,
    claimOwner: null,
    pendingAction: "spawn",
    structuredHost: {
      endpoint: "stdio:replacement-staging",
      process: null,
      writerClaimEpoch: 5,
    },
  });
});

test("the recovery reservation converges repeated calls onto one successor spawn", async () => {
  const sessionId = crypto.randomUUID();
  const conversationId = `conversation_${crypto.randomUUID()}` as const;
  const parentConversationId = `conversation_${crypto.randomUUID()}` as const;
  const directory = path.join(sandbox, `legacy-claude-reboot-${sessionId}`);
  const cwd = path.join(directory, "fixture-workspace");
  const artifactPath = path.join(directory, "claude-projects", "fixture-workspace", `${sessionId}.jsonl`);
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
  fs.writeFileSync(artifactPath, `${JSON.stringify({
    type: "assistant",
    cwd,
    sessionId,
    message: { role: "assistant", content: [{ type: "text", text: "privacy-safe recovery fixture" }] },
  })}\n`);
  const registryFilename = path.join(directory, "registry.json");
  const runtimeFilename = path.join(directory, "runtime.sqlite");
  const transcriptDigest = () => crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex");
  const beforeTranscript = transcriptDigest();
  const profile = emptyLaunchProfile({
    cwd,
    model: "claude-fable-5",
    effort: "high",
    permissionMode: "bypassPermissions",
    readOnly: false,
    title: "Recover issue #913 identity",
    parentConversationId,
  });
  let registry = new AgentRegistry(registryFilename, undefined, undefined, { sqliteMode: "off" });
  const original = registry.beginSpawnRequest({
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "default",
    conversationId,
    parentConversationId: profile.parentConversationId,
    expectedArtifactPath: artifactPath,
    launchProfile: profile,
  });
  if (original.kind !== "created") throw new Error("legacy launch receipt was unavailable");
  const key = { engine: "claude" as const, sessionId };
  const originalSettlement = registry.settleSpawn(original.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "default",
    launchProfile: profile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 2_260,
      protocolVersion: "2.1.214",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });
  if (originalSettlement.kind !== "settled") throw new Error("legacy launch did not settle");

  let journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey: key,
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      accountId: null,
      cwd,
      artifactPath,
      capabilities: { steer: false, structuredAttention: true },
      activeTurnId: "turn-before-reboot",
    },
  });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "turn.interrupted",
    payload: { conversationId, turnId: "turn-before-reboot" },
  });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "host.degraded",
    payload: { conversationId },
  });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "turn.started",
    payload: { conversationId, turnId: "turn-after-reboot" },
  });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: { conversationId, host: "dead" },
  });
  journal.close();

  registry = new AgentRegistry(registryFilename, undefined, undefined, { sqliteMode: "off" });
  journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
  const rebootEvents = journal.replay(0).events.slice(-4);
  expect(rebootEvents.map((event) => event.kind)).toEqual([
    "turn-ended",
    "session-status",
    "turn-started",
    "session-status",
  ]);
  expect(rebootEvents.map((event) => ({
    outcome: event.payload.outcome ?? null,
    host: event.payload.host ?? null,
  }))).toEqual([
    { outcome: "interrupted", host: null },
    { outcome: null, host: "unhosted" },
    { outcome: null, host: null },
    { outcome: null, host: "dead" },
  ]);
  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId,
    sessionKey: key,
    hostKind: "claude-broker",
    host: "dead",
    turn: "running",
    accountId: null,
    cwd,
    artifactPath,
  }]);

  let spawnCalls = 0;
  const recover = () => recoverDeadStructuredConversation({ path: artifactPath, conversationId }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: (engine, accountId) => {
      expect({ engine, accountId }).toEqual({ engine: "claude", accountId: "default" });
      return {
        engine: "claude",
        accountId: "default",
        kind: "managed",
        home: path.join(directory, "account"),
        transcriptRoot: path.dirname(path.dirname(artifactPath)),
        env: { NODE_ENV: "test" },
      };
    },
    spawn: async (input) => {
      spawnCalls += 1;
      expect(input.receipt).toMatchObject({
        conversationId,
        purpose: "resume-successor",
        accountId: "default",
        resumeSourcePath: artifactPath,
      });
      expect(input.spec).toMatchObject({
        cwd,
        ["transcript"]: artifactPath,
        launchProfile: { ...profile, title: "Recover issue #913 identity" },
      });
      expect(structuredResumeSessionId(input)).toBe(sessionId);
      const claimed = registry.claimStructuredHost(key, { pid: process.pid, startIdentity: null }, { allowUnhosted: true });
      if (!claimed?.claimOwner || !claimed.structuredHost) throw new Error("legacy recovery claim was unavailable");
      const staged = registry.stageStructuredSpawn(input.receipt.launchId, {
        key,
        artifactPath,
        cwd,
        accountId: "default",
        launchProfile: profile,
        status: "idle",
        host: null,
        structuredHost: {
          ...claimed.structuredHost,
          endpoint: "stdio:recovered",
          process: { pid: process.pid, startIdentity: null },
          writerClaimEpoch: claimed.claimEpoch,
        },
        claimEpoch: claimed.claimEpoch,
        claimOwner: claimed.claimOwner,
        pendingAction: "spawn",
      });
      if (staged.kind !== "settled") throw new Error("legacy recovery staging failed");
      const settled = registry.finalizeStructuredSpawn(input.receipt.launchId);
      if (settled.kind !== "settled") throw new Error("legacy recovery settlement failed");
      journal.append({
        scope: { type: "session", id: conversationId },
        kind: "session-status",
        payload: {
          conversationId,
          sessionKey: key,
          hostKind: "claude-broker",
          host: "hosted",
          turn: "idle",
          provenance: "structured",
          accountId: "default",
          cwd,
          artifactPath,
          capabilities: { steer: false, structuredAttention: true },
          activeTurnId: null,
        },
      });
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled" as const,
      };
    },
  });

  const [first, duplicate] = await Promise.all([recover(), recover()]);
  const laterRetry = await recover();

  expect(first).toMatchObject({ conversationId, path: artifactPath, spawned: true });
  expect(duplicate).toEqual(first);
  expect(laterRetry).toMatchObject({ conversationId, path: artifactPath, spawned: false });
  expect(spawnCalls).toBe(1);
  expect(Object.values(registry.snapshot().receipts).filter((receipt) =>
    receipt.conversationId === conversationId && receipt.purpose === "resume-successor")).toHaveLength(1);
  expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
    accountId: "default",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:recovered",
      process: { pid: process.pid, startIdentity: null },
    },
    pendingAction: null,
  });
  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId,
    hostKind: "claude-broker",
    host: "hosted",
    turn: "idle",
    accountId: "default",
  }]);
  expect(transcriptDigest()).toBe(beforeTranscript);
  journal.close();
});

test("ordinary recovery prefers the durable generation title over stale entry titles", async () => {
  for (const staleTitle of [null, "Codex session"] as const) {
    const sessionId = crypto.randomUUID();
    const directory = path.join(sandbox, `title-precedence-${sessionId}`);
    const cwd = path.join(directory, "workspace");
    const artifactPath = path.join(directory, `${sessionId}.jsonl`);
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(artifactPath, "");
    const filename = path.join(directory, "registry.json");
    let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
    const profile = emptyLaunchProfile({ cwd, readOnly: false, title: "Durable issue #913 title" });
    const begun = registry.beginSpawnRequest({
      engine: "codex",
      cwd,
      transport: "structured",
      accountId: "default",
      expectedArtifactPath: artifactPath,
      launchProfile: profile,
    });
    if (begun.kind !== "created") throw new Error("recovery fixture receipt was unavailable");
    const settled = registry.settleSpawn(begun.receipt.launchId, {
      key: { engine: "codex", sessionId },
      artifactPath,
      cwd,
      accountId: "default",
      launchProfile: profile,
      status: "dead",
      host: null,
      claimEpoch: 0,
      claimOwner: null,
      pendingAction: null,
    });
    if (settled.kind !== "settled") throw new Error("recovery fixture did not settle");
    const snapshot = registry.snapshot();
    const entry = snapshot.entries[`codex:${sessionId}`];
    if (!entry?.launchProfile) throw new Error("recovery fixture entry is missing");
    entry.launchProfile.title = staleTitle;
    fs.writeFileSync(filename, `${JSON.stringify(snapshot, null, 2)}\n`);
    registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });

    const recovered = await recoverDeadStructuredConversation({
      path: artifactPath,
      conversationId: begun.receipt.conversationId,
    }, {
      registry,
      client: {} as RuntimeHostClient,
      transportAvailable: () => true,
      resolveAccount: () => ({
        engine: "codex",
        accountId: "default",
        kind: "managed",
        home: path.join(directory, "account"),
        transcriptRoot: directory,
        env: { NODE_ENV: "test" },
      }),
      spawn: async (input) => {
        expect(input.spec.launchProfile?.title).toBe("Durable issue #913 title");
        return {
          ok: true,
          target: null,
          path: artifactPath,
          launchId: input.receipt.launchId,
          conversationId: input.receipt.conversationId,
          launched: true,
          retrySafe: false,
          initialMessage: "delivered" as const,
          state: "settled" as const,
        };
      },
    });

    expect(recovered).toMatchObject({ path: artifactPath, spawned: true });
  }
});

test("dead Codex structured recovery retains ownership and starts a pane-less resume host", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, sessionId);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const parentPath = path.join(cwd, "parent.jsonl");
  const parent = registry.ensureConversation("codex", parentPath, "retained-account");
  const reviewed = registry.ensureConversation("codex", path.join(cwd, "reviewed.jsonl"), "retained-account");
  const profile = emptyLaunchProfile({
    cwd,
    model: "gpt-5.6-luna",
    effort: "high",
    readOnly: true,
    permissionMode: "never",
    allowSubagents: true,
    parentConversationId: parent.id,
    title: "recovery · Restore Codex review session",
    goal: { objective: "Restore Codex review session", status: "active", tokensUsed: null, timeUsedSeconds: null },
  });
  const conversation = registry.ensureConversation("codex", artifactPath, "retained-account");
  const pipelineId = `recovery-priority-${sessionId}`;
  const taskId = `recovery-priority-task-${sessionId}`;
  savePipelines([...loadPipelines(), buildPipeline({
    id: pipelineId,
    task: "Recover prioritized stage",
    taskIds: [taskId],
    project: "fixture",
    repoDir: cwd,
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null, onFail: null,
      effectiveRole: { roleId: "builder", engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: "Builder" } }],
    srcPath: null,
    srcConversationId: null,
    now: new Date(0).toISOString(),
  })]);
  registry.rememberMembership(conversation.id, {
    kind: "pipeline", containerId: pipelineId, role: "builder", slot: "build",
    stageId: "build", stageOrder: 0, round: 1, parentConversationId: null,
  });
  const taskDb = new Database(statePath("state.sqlite"));
  taskDb.query("INSERT OR REPLACE INTO state_rows (collection, row_key, value_json, row_order, row_revision, controller_active) VALUES ('tasks', ?, ?, 1, 1, 0)")
    .run(`t:${taskId}`, JSON.stringify({ priority: "high" }));
  const original = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    accountId: "retained-account",
    conversationId: conversation.id,
    parentConversationId: parent.id,
    parentSessionKey: { engine: "codex", sessionId: "parent-session" },
    parentArtifactPath: parentPath,
    role: "reviewer",
    reviewsConversationId: reviewed.id,
    launchProfile: profile,
  });
  if (original.kind !== "created") throw new Error("expected original lineage receipt");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "retained-account",
    launchProfile: profile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 4,
      protocolVersion: "v2",
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: null,
    pendingAction: null,
  });
  const account: AccountContext = {
    engine: "codex",
    accountId: "retained-account",
    kind: "managed",
    home: path.join(cwd, "account"),
    transcriptRoot: cwd,
    env: { NODE_ENV: "test" },
  };
  const spawnCalls: unknown[] = [];

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: (engine, accountId) => {
      expect(engine).toBe("codex");
      expect(accountId).toBe("retained-account");
      return account;
    },
    spawn: async (input) => {
      spawnCalls.push(input);
      const prioritySource = cpuPriorityFromEnv(input.account.env);
      expect(prioritySource.taskIds).toEqual([taskId]);
      expect(readCpuPriority(prioritySource)).toBe("high");
      const access = materializeStructuredHostAccess(
        { readOnly: true, sandbox: "restricted" }, input.account.env, "recovery-capability", path.join(cwd, "scratch"),
      );
      try {
        expect(cpuPriorityFromEnv(access.env)).toEqual(prioritySource);
      } finally { access.cleanup(); }
      taskDb.query("UPDATE state_rows SET value_json = ? WHERE collection = 'tasks' AND row_key = ?")
        .run(JSON.stringify({ priority: "low" }), `t:${taskId}`);
      expect(readCpuPriority(prioritySource)).toBe("low");
      expect(readCpuPriority(cpuPriorityFromEnv(input.account.env))).toBe("low");
      expect(input.prompt).toBe("");
      expect(structuredResumeSessionId(input)).toBe(sessionId);
      expect(input.receipt).toMatchObject({
        conversationId: conversation.id,
        parentConversationId: parent.id,
        purpose: "resume-successor",
        transport: "structured",
        accountId: "retained-account",
      });
      expect(input.spec).toMatchObject({
        cwd,
        engine: "codex",
        ["transcript"]: artifactPath,
        launchProfile: { ...profile, title: "recovery · Restore Codex review session" },
      });
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled",
      };
    },
  });

  expect(spawnCalls).toHaveLength(1);
  expect(result).toMatchObject({
    target: null,
    path: artifactPath,
    conversationId: conversation.id,
    spawned: true,
  });
  const lineageEdges = Object.values(registry.snapshot().lineageEdges)
    .filter((edge) => edge.childConversationId === conversation.id);
  expect(lineageEdges).toHaveLength(1);
  expect(lineageEdges[0]).toMatchObject({
    parentConversationId: parent.id,
    parentSessionKey: { engine: "codex", sessionId: "parent-session" },
    parentArtifactPath: parentPath,
    kind: "review",
    role: "reviewer",
    reviewsConversationId: reviewed.id,
    source: "viewer-spawn",
    evidence: { launchId: original.receipt.launchId },
  });
  taskDb.close();
  savePipelines(loadPipelines().filter(pipeline => pipeline.id !== pipelineId));
});

test("dead Claude structured recovery retains ownership and starts a pane-less resume host", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `claude-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const parentPath = path.join(cwd, "reviewed.jsonl");
  const reviewed = registry.ensureConversation("claude", parentPath, "retained-claude-account");
  const parent = registry.ensureConversation("claude", path.join(cwd, "parent.jsonl"), "retained-claude-account");
  const profile = emptyLaunchProfile({
    cwd,
    model: "claude-opus-5-1",
    effort: "high",
    permissionMode: "default",
    allowSubagents: true,
    parentConversationId: reviewed.id,
    title: "recovery · Restore Claude review session",
    goal: { objective: "Restore Claude review session", status: "active", tokensUsed: null, timeUsedSeconds: null },
  });
  const conversation = registry.ensureConversation("claude", artifactPath, "retained-claude-account");
  const original = registry.beginSpawnRequest({
    engine: "claude",
    cwd,
    accountId: "retained-claude-account",
    conversationId: conversation.id,
    parentConversationId: parent.id,
    parentSessionKey: { engine: "claude", sessionId: "parent-session" },
    parentArtifactPath: path.join(cwd, "parent.jsonl"),
    role: "reviewer",
    reviewsConversationId: reviewed.id,
    launchProfile: profile,
  });
  if (original.kind !== "created") throw new Error("expected original lineage receipt");
  registry.upsert({
    key: { engine: "claude", sessionId },
    artifactPath,
    cwd,
    accountId: "retained-claude-account",
    launchProfile: profile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 9,
      protocolVersion: "v2",
      writerClaimEpoch: 5,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 5,
    claimOwner: null,
    pendingAction: null,
  });
  const account: AccountContext = {
    engine: "claude",
    accountId: "retained-claude-account",
    kind: "managed",
    home: path.join(cwd, "account"),
    transcriptRoot: cwd,
    env: { NODE_ENV: "test" },
  };
  let spawnCalls = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: (engine, accountId) => {
      expect(engine).toBe("claude");
      expect(accountId).toBe("retained-claude-account");
      return account;
    },
    spawn: async (input) => {
      spawnCalls += 1;
      expect(input.prompt).toBe("");
      expect(structuredResumeSessionId(input)).toBe(sessionId);
      expect(input.receipt).toMatchObject({
        conversationId: conversation.id,
        parentConversationId: parent.id,
        purpose: "resume-successor",
        transport: "structured",
        accountId: "retained-claude-account",
      });
      expect(input.spec).toMatchObject({
        cwd,
        engine: "claude",
        ["transcript"]: artifactPath,
        launchProfile: { ...profile, title: "recovery · Restore Claude review session" },
      });
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled",
      };
    },
  });

  expect(spawnCalls).toBe(1);
  expect(result).toMatchObject({
    target: null,
    path: artifactPath,
    conversationId: conversation.id,
    spawned: true,
  });
  const lineageEdges = Object.values(registry.snapshot().lineageEdges)
    .filter((edge) => edge.childConversationId === conversation.id);
  expect(lineageEdges).toHaveLength(1);
  expect(lineageEdges[0]).toMatchObject({
    parentConversationId: parent.id,
    parentSessionKey: { engine: "claude", sessionId: "parent-session" },
    parentArtifactPath: path.join(cwd, "parent.jsonl"),
    kind: "review",
    role: "reviewer",
    reviewsConversationId: reviewed.id,
    source: "viewer-spawn",
    evidence: { launchId: original.receipt.launchId },
  });
});

test("Codex and Claude worker and root recovery retain their original lineage shape", async () => {
  for (const engine of ["codex", "claude"] as const) {
    for (const role of ["worker", "root"] as const) {
      const sessionId = crypto.randomUUID();
      const cwd = path.join(sandbox, `${engine}-${role}-${sessionId}`);
      const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(artifactPath, "");
      const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
      const parentPath = path.join(cwd, "parent.jsonl");
      const parent = registry.ensureConversation(engine, parentPath, `${engine}-account`);
      const profile = emptyLaunchProfile({
        cwd, readOnly: false,
        parentConversationId: role === "worker" ? parent.id : null,
        role,
        title: `Recover ${engine} ${role} lineage`,
      });
      const conversation = registry.ensureConversation(engine, artifactPath, `${engine}-account`);
      if (role === "worker") {
        const original = registry.beginSpawnRequest({
          engine,
          cwd,
          accountId: `${engine}-account`,
          conversationId: conversation.id,
          parentConversationId: parent.id,
          parentSessionKey: { engine, sessionId: "parent-session" },
          parentArtifactPath: parentPath,
          role,
          launchProfile: profile,
        });
        if (original.kind !== "created") throw new Error("expected original worker lineage receipt");
      }
      registry.upsert({
        key: { engine, sessionId },
        artifactPath,
        cwd,
        accountId: `${engine}-account`,
        launchProfile: profile,
        status: "dead",
        host: null,
        structuredHost: {
          kind: engine === "codex" ? "codex-app-server" : "claude-broker",
          endpoint: "stdio:released",
          process: null,
          eventCursor: 0,
          protocolVersion: "v2",
          writerClaimEpoch: 1,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        },
        claimEpoch: 1,
        claimOwner: null,
        pendingAction: null,
      });
      const account: AccountContext = {
        engine,
        accountId: `${engine}-account`,
        kind: "managed",
        home: path.join(cwd, "account"),
        transcriptRoot: cwd,
        env: { NODE_ENV: "test" },
      };

      await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
        registry,
        client: {} as RuntimeHostClient,
        transportAvailable: () => true,
        resolveAccount: () => account,
        spawn: async (input) => ({
          ok: true,
          target: null,
          path: artifactPath,
          launchId: input.receipt.launchId,
          conversationId: conversation.id,
          launched: true,
          retrySafe: false,
          initialMessage: "delivered" as const,
          state: "settled",
        }),
      });

      const lineage = registry.snapshot().lineageEdges[conversation.id];
      if (role === "worker") {
        expect(lineage).toMatchObject({
          parentConversationId: parent.id,
          parentSessionKey: { engine, sessionId: "parent-session" },
          parentArtifactPath: parentPath,
          kind: "spawn",
          role: "worker",
        });
      } else {
        expect(lineage).toBeUndefined();
      }
    }
  }
});

test("live structured ownership prevents a duplicate recovery host", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `live-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "retained-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "retained-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:live",
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 7,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: "structured-host:live",
    pendingAction: null,
  });
  let spawnCalls = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    transportAvailable: () => true,
    spawn: async () => {
      spawnCalls += 1;
      throw new Error("duplicate structured host");
    },
  });

  expect(result).toMatchObject({ target: null, conversationId: conversation.id, spawned: false });
  expect(spawnCalls).toBe(0);
});

test("recovery never clears a host after its ownership is revoked during writer admission", async () => {
  const { registryLockHolder } = await import("@/lib/agent/registryLockHolderFixture");
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `revoked-recovery-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const holder = registryLockHolder(path.join(cwd, "registry.sqlite"));
  const conversation = registry.ensureConversation("codex", artifactPath, "retained-account");
  registry.upsert({
    key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "retained-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:revoked", process: { pid: process.pid, startIdentity: null },
      eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 4, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 4, claimOwner: "structured-host:revoked", pendingAction: null,
  });
  const before = registry.readOnlySnapshot().entries[`codex:${sessionId}`];
  let current = true;
  let revoke: ReturnType<typeof setTimeout> | undefined;
  try {
    await holder.hold(150);
    await expect(recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
      registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
      ownership: {
        operationId: "recovery-revocation", revision: 1,
        owns: async () => current,
        assertCurrent: () => { if (!current) throw new Error("structured recovery operation is superseded"); },
        releaseHost: async () => { revoke = setTimeout(() => { current = false; }, 10); return true; },
      },
      spawn: async () => { throw new Error("revoked recovery must not spawn"); },
    })).rejects.toThrow("superseded");
    expect(current).toBe(false);
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toEqual(before);
  } finally {
    if (revoke) clearTimeout(revoke);
    await holder.close();
    registry.close();
  }
});

test("recovery cleanup preserves its successor when ownership is revoked during termination admission", async () => {
  const { registryLockHolder } = await import("@/lib/agent/registryLockHolderFixture");
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `revoked-cleanup-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const holder = registryLockHolder(path.join(cwd, "registry.sqlite"));
  const conversation = registry.ensureConversation("codex", artifactPath, "retained-account");
  registry.upsert({ key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "retained-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "dead", host: null, structuredHost: null,
    claimEpoch: 4, claimOwner: null, pendingAction: null });
  const account: AccountContext = { engine: "codex", accountId: "retained-account", kind: "managed",
    home: path.join(cwd, "account"), transcriptRoot: cwd, env: { NODE_ENV: "test" } };
  let current = true;
  let authorizationCalls = 0;
  let releaseCalls = 0;
  let revoke: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
      registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
      resolveAccount: () => account,
      ownership: {
        operationId: "recovery-cleanup-revocation", revision: 1,
        owns: async () => current,
        assertCurrent: () => { if (!current) throw new Error("structured recovery operation is superseded"); },
        authorizeAccount: async () => {
          if (++authorizationCalls >= 3) {
            await holder.hold(150);
            revoke = setTimeout(() => { current = false; }, 10);
            throw new Error("authorization changed after host publication");
          }
        },
        releaseHost: async () => { releaseCalls += 1; return true; },
      },
      spawn: async input => {
        input.resumeAdmission?.beforeClaim();
        const claim = registry.claimStructuredHost({ engine: "codex", sessionId }, { pid: process.pid, startIdentity: null }, {
          allowUnhosted: true,
          setupHost: { kind: "codex-app-server", endpoint: "stdio:successor", process: null, eventCursor: 0, protocolVersion: "v2",
            writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
          setupEntry: { artifactPath, cwd, accountId: "retained-account", launchProfile: emptyLaunchProfile({ cwd, readOnly: false }) },
        });
        if (!claim?.claimOwner) throw new Error("successor host claim was unavailable");
        input.resumeAdmission?.claimed(claim);
        return { ok: true, target: null, path: artifactPath, launchId: input.receipt.launchId,
          conversationId: conversation.id, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
      },
    }).then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect(releaseCalls).toBe(1);
    expect((result as Error).message).toContain("superseded");
    expect(current).toBe(false);
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "dead", claimEpoch: 5, claimOwner: expect.any(String),
      structuredHost: { endpoint: "stdio:successor", writerClaimEpoch: 5, process: null },
    });
  } finally {
    if (revoke) clearTimeout(revoke);
    await holder.close();
    registry.close();
  }
});

test("a live owner with a pending action stays synchronizing and never spawns a successor", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `live-pending-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "pending-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "pending-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:live-pending",
      /* PID-only evidence is unverified, so it must remain fenced. */
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 3,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`,
    pendingAction: "spawn",
  });
  let spawnCalls = 0;
  let recoveryError: unknown = null;

  try {
    await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
      registry,
      client: {} as RuntimeHostClient,
      transportAvailable: () => true,
      resolveAccount: () => ({
        engine: "codex",
        accountId: "pending-account",
        kind: "managed",
        home: cwd,
        transcriptRoot: cwd,
        env: { NODE_ENV: "test" },
      }),
      spawn: async () => {
        spawnCalls += 1;
        throw new Error("the live owner must block successor admission");
      },
    });
  } catch (error) {
    recoveryError = error;
  }

  expect(recoveryError).toEqual(expect.objectContaining({ message: expect.stringContaining("synchronizing") }));
  expect(spawnCalls).toBe(0);
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`,
    pendingAction: "spawn",
  });
  expect(Object.values(registry.snapshot().receipts).filter((receipt) =>
    receipt.conversationId === conversation.id && receipt.purpose === "resume-successor",
  )).toHaveLength(0);
});

test("a terminal row with a live or unverifiable process still takes the successor path", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `terminal-live-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "terminal-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "terminal-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:terminal-live",
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 5,
      protocolVersion: "v2",
      writerClaimEpoch: 2,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 2,
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`,
    pendingAction: null,
  });
  let spawnCalls = 0;

  const recovered = await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: () => ({
      engine: "codex",
      accountId: "terminal-account",
      kind: "managed",
      home: cwd,
      transcriptRoot: cwd,
      env: { NODE_ENV: "test" },
    }),
    spawn: async (input) => {
      spawnCalls += 1;
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled" as const,
      };
    },
  });

  expect(recovered).toMatchObject({ conversationId: conversation.id, spawned: true });
  expect(spawnCalls).toBe(1);
});

test("issue 611: a live host parked behind a provider limit is held, not published and not replaced", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `parked-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "parked-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "parked-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:parked",
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 11,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: "structured-host:parked",
    pendingAction: null,
  });
  /* The runtime's own reading of the account, exactly as the quota controller
     records it — never the transcript prose at the quota-warning prompt. */
  const now = Date.now();
  const resetAt = Math.floor(now / 1_000) + 3_600;
  const observedAt = new Date(now).toISOString();
  registry.recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: "parked-account",
      authenticated: true,
      authCheckedAt: observedAt,
      limits: {
        session: { usedPercent: 100, resetsAt: resetAt },
        weekly: { usedPercent: 31, resetsAt: resetAt + 86_400 },
        plan: "pro",
        capturedAt: Math.floor(now / 1_000),
      },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt,
      bootId: "boot-parked",
    }],
    signature: null,
    bootId: "boot-parked",
    now: observedAt,
    minimumGapMs: 60_000,
  });
  let spawnCalls = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    transportAvailable: () => true,
    spawn: async () => {
      spawnCalls += 1;
      throw new Error("a parked host must not be replaced");
    },
  });

  expect(result).toEqual({
    target: null,
    path: artifactPath,
    conversationId: conversation.id,
    spawned: false,
    hold: {
      reason: "quota_exhausted",
      accountId: "parked-account",
      until: new Date(resetAt * 1_000).toISOString(),
      resetKnown: true,
    },
  });
  /* The park belongs to the account, so the host keeps its process and its
     claim: terminating it would throw away the continuation the caller wants. */
  expect(spawnCalls).toBe(0);
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimOwner: "structured-host:parked",
    structuredHost: { endpoint: "stdio:parked" },
  });
});

test("issue 611: a live host whose account is spent with no reset is held on a bounded recheck, then published once it reads usable", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `unknown-reset-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "spent-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "spent-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:spent",
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 7,
      protocolVersion: "v2",
      writerClaimEpoch: 2,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 2,
    claimOwner: "structured-host:spent",
    pendingAction: null,
  });
  /* The exact reading the deadlock was about: the window is spent and the
     provider named no reset, so nothing can say when it comes back. */
  const observedAt = new Date().toISOString();
  const recordObservation = (usedPercent: number, resetsAt: number | null, at: string) => registry.recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: "spent-account",
      authenticated: true,
      authCheckedAt: at,
      limits: {
        session: { usedPercent, resetsAt },
        weekly: { usedPercent: 44, resetsAt: null },
        plan: "pro",
        capturedAt: Math.floor(Date.parse(at) / 1_000),
      },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt: at,
      bootId: "boot-spent",
    }],
    signature: null,
    bootId: "boot-spent",
    now: at,
    minimumGapMs: 0,
  });
  recordObservation(100, null, observedAt);
  let spawnCalls = 0;
  const recover = () => recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    transportAvailable: () => true,
    spawn: async () => {
      spawnCalls += 1;
      throw new Error("a host held on an unknown reset must not be replaced");
    },
  });

  const held = await recover();

  /* Not publish-ready: the caller is handed a hold, so nothing is enqueued into
     an account that cannot start a turn. Not an open-ended wait either: the
     hold names a recheck ahead of now, and says the reset is unknown. */
  expect(held).toMatchObject({
    target: null,
    path: artifactPath,
    conversationId: conversation.id,
    spawned: false,
    hold: { reason: "quota_exhausted", accountId: "spent-account", resetKnown: false },
  });
  const until = Date.parse(held!.hold!.until);
  expect(until).toBeGreaterThan(Date.parse(observedAt));
  expect(until).toBeLessThanOrEqual(Date.parse(observedAt) + UNKNOWN_RESET_RECHECK_MS + 1);
  /* Everything the caller came back for survives the hold: the process, the
     claim, and the transcript generation the continuation lives in. */
  expect(spawnCalls).toBe(0);
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimOwner: "structured-host:spent",
    structuredHost: { endpoint: "stdio:spent", writerClaimEpoch: 2 },
  });

  /* Usable state arrives — the same host, the same claim, now publishable. */
  recordObservation(12, null, new Date().toISOString());

  expect(await recover()).toEqual({
    target: null,
    path: artifactPath,
    conversationId: conversation.id,
    spawned: false,
  });
  expect(spawnCalls).toBe(0);
});

test("a dead structured process cannot masquerade as publish-ready ownership", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `stale-owner-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  const staleProcess = { pid: 2_000_000_000, startIdentity: "stale-wrapper" };
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "retained-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "retained-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:stale",
      process: staleProcess,
      eventCursor: 7,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: `structured-host:${JSON.stringify(staleProcess)}`,
    pendingAction: null,
  });
  let spawnCalls = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: () => ({
      engine: "codex",
      accountId: "retained-account",
      kind: "managed",
      home: cwd,
      transcriptRoot: cwd,
      env: { NODE_ENV: "test" },
    }),
    spawn: async (input) => {
      spawnCalls += 1;
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered",
        state: "settled",
      };
    },
  });

  expect(result).toMatchObject({ target: null, conversationId: conversation.id, spawned: true });
  expect(spawnCalls).toBe(1);
});

test.each(["codex", "claude"] as const)("duplicate %s recovery clicks reuse one stale-live recovery until host publication", async (engine) => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `${engine}-publication-barrier-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation(engine, artifactPath, `${engine}-account`);
  const profile = emptyLaunchProfile({ cwd, readOnly: false });
  const key = { engine, sessionId } as const;
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: `${engine}-account`,
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      endpoint: "stdio:stale",
      process: { pid: 2_000_000_000, startIdentity: `${engine}-stale-process` },
      eventCursor: 0,
      protocolVersion: "v2",
      writerClaimEpoch: 1,
      activeTurnRef: `${engine}-stale-turn`,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  const account: AccountContext = {
    engine,
    accountId: `${engine}-account`,
    kind: "managed",
    home: path.join(cwd, "account"),
    transcriptRoot: cwd,
    env: { NODE_ENV: "test" },
  };
  let releasePublication!: () => void;
  const publication = new Promise<void>((resolve) => { releasePublication = resolve; });
  let claimed!: () => void;
  const claimObserved = new Promise<void>((resolve) => { claimed = resolve; });
  let spawnCalls = 0;
  let deliveryDrainRequests = 0;
  let admissions = 0;
  let terminalRejections = 0;
  const recoverFromClick = async () => {
    const recovered = await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
      registry,
      client: {} as RuntimeHostClient,
      transportAvailable: () => true,
      resolveAccount: () => account,
      spawn: async (input) => {
        spawnCalls += 1;
        registry.upsert({
          key,
          artifactPath,
          cwd,
          accountId: `${engine}-account`,
          launchProfile: profile,
          status: "unhosted",
          host: null,
          structuredHost: {
            kind: engine === "codex" ? "codex-app-server" : "claude-broker",
            endpoint: "stdio:pending",
            process: null,
            eventCursor: 0,
            protocolVersion: "v2",
            writerClaimEpoch: 2,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          },
          claimEpoch: 2,
          claimOwner: "structured-host:publication-barrier",
          pendingAction: "spawn",
        });
        claimed();
        await publication;
        registry.upsert({
          key,
          artifactPath,
          cwd,
          accountId: `${engine}-account`,
          launchProfile: profile,
          status: "idle",
          host: null,
          structuredHost: {
            kind: engine === "codex" ? "codex-app-server" : "claude-broker",
            endpoint: "stdio:published",
            process: { pid: process.pid, startIdentity: "publication-barrier" },
            eventCursor: 0,
            protocolVersion: "v2",
            writerClaimEpoch: 2,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          },
          claimEpoch: 2,
          claimOwner: "structured-host:publication-barrier",
          pendingAction: null,
        });
        return {
          ok: true,
          target: null,
          path: artifactPath,
          launchId: input.receipt.launchId,
          conversationId: conversation.id,
          launched: true,
          retrySafe: false,
          initialMessage: "delivered" as const,
          state: "settled",
        };
      },
      requestDeliveryDrain: () => {
        const published = registry.snapshot().entries[`${engine}:${sessionId}`];
        expect(published).toMatchObject({ status: "idle", pendingAction: null });
        expect(published?.structuredHost?.process).not.toBeNull();
        deliveryDrainRequests += 1;
      },
    });
    const entry = registry.snapshot().entries[`${engine}:${sessionId}`];
    if (!recovered || !entry?.structuredHost?.process || !entry.claimOwner) terminalRejections += 1;
    else admissions += 1;
  };

  const first = recoverFromClick();
  await claimObserved;
  const second = recoverFromClick();
  await Promise.resolve();
  expect(admissions).toBe(0);
  expect(terminalRejections).toBe(0);
  releasePublication();
  await Promise.all([first, second]);

  expect(spawnCalls).toBe(1);
  expect(deliveryDrainRequests).toBe(1);
  expect(admissions).toBe(2);
  expect(terminalRejections).toBe(0);
});

test("a registered legacy Claude transcript bridges into the structured broker", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `legacy-claude-bridge-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("claude", artifactPath, "default");
  expect(registry.snapshot().entries[`claude:${sessionId}`]).toBeUndefined();
  let spawnCalls = 0;
  let drainRequests = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: (engine, accountId) => {
      expect({ engine, accountId }).toEqual({ engine: "claude", accountId: "default" });
      return {
        engine: "claude",
        accountId: "default",
        kind: "managed",
        home: path.join(cwd, "account"),
        transcriptRoot: cwd,
        env: { NODE_ENV: "test" },
      };
    },
    spawn: async (input) => {
      spawnCalls += 1;
      expect(input.receipt).toMatchObject({
        conversationId: conversation.id,
        purpose: "resume-successor",
        transport: "structured",
        accountId: "default",
      });
      expect(input.spec).toMatchObject({
        engine: "claude",
        ["transcript"]: artifactPath,
      });
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled",
      };
    },
    requestDeliveryDrain: () => { drainRequests += 1; },
  });

  expect(result).toMatchObject({
    conversationId: conversation.id,
    path: artifactPath,
    spawned: true,
  });
  expect(spawnCalls).toBe(1);
  expect(drainRequests).toBe(1);
});

test("a registered legacy Codex transcript bridges into the structured app server", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `legacy-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "legacy-account");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "legacy-account",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "tmux",
    conversationId: conversation.id,
    expectedArtifactPath: artifactPath,
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false, title: "Recover legacy Codex tmux ownership" }),
  });
  const failedStructuredAttempt = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "structured",
    conversationId: conversation.id,
    expectedArtifactPath: artifactPath,
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false, title: "Recover legacy Codex structured ownership" }),
  });
  registry.failSpawn(failedStructuredAttempt.receipt.launchId, "structured launch failed before ownership");
  let spawnCalls = 0;
  let drainRequests = 0;

  const result = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    resolveAccount: (engine, accountId) => {
      expect({ engine, accountId }).toEqual({ engine: "codex", accountId: "legacy-account" });
      return {
        engine: "codex",
        accountId: "legacy-account",
        kind: "managed",
        home: path.join(cwd, "account"),
        transcriptRoot: cwd,
        env: { NODE_ENV: "test" },
      };
    },
    spawn: async (input) => {
      spawnCalls += 1;
      expect(input.receipt).toMatchObject({
        conversationId: conversation.id,
        purpose: "resume-successor",
        transport: "structured",
        accountId: "legacy-account",
      });
      expect(input.spec).toMatchObject({
        engine: "codex",
        ["transcript"]: artifactPath,
      });
      return {
        ok: true,
        target: null,
        path: artifactPath,
        launchId: input.receipt.launchId,
        conversationId: conversation.id,
        launched: true,
        retrySafe: false,
        initialMessage: "delivered" as const,
        state: "settled",
      };
    },
    requestDeliveryDrain: () => { drainRequests += 1; },
  });

  expect(result).toMatchObject({
    conversationId: conversation.id,
    path: artifactPath,
    spawned: true,
  });
  expect(spawnCalls).toBe(1);
  expect(drainRequests).toBe(1);
});


test("resume waits for a short account mutation and starts one successor", async () => {
  const { withAccountMutationLockAsync } = await import("@/lib/accounts/accountMutation");
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `contended-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"));
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  registry.upsert({ key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false, title: "Resume after short mutation" }), status: "dead", host: null,
    structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null });
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const holder = withAccountMutationLockAsync(async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); }, { holder: "short mutation" });
  await ready;
  let spawns = 0;
  const recovery = recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
    registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
    spawn: async (input) => {
      spawns += 1;
      return { ok: true, target: null, path: artifactPath, launchId: input.receipt.launchId, conversationId: conversation.id,
        launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
    }, requestDeliveryDrain: () => {},
  });
  try {
    await Bun.sleep(30);
    expect(spawns).toBe(0);
    release(); await holder;
    expect(await recovery).toMatchObject({ spawned: true, conversationId: conversation.id });
    expect(spawns).toBe(1);
  } finally { release(); await holder; await recovery.catch(() => {}); }
});

/* Recovery runs from the pipeline controller and the delivery queue, often
   while startup still settles. On a production-sized registry copy each whole
   snapshot here rebuilt retained history on the serving loop: 0.3-0.4 s for
   the candidate, 3 s inside writer admission for the predecessor epoch. Each
   check names one host and one launch, so each is a keyed read. */
test.each(["current", "owner", "epoch", "writer", "operation"] as const)("resume checks %s custody before handing predecessor evidence to its successor without a whole registry snapshot", async boundary => {
  const sessionId = ["c0000000", "0000", "4000", "8000", "000000000005"].join("-");
  const cwd = path.join(sandbox, `keyed-${boundary}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const key = { engine: "codex" as const, sessionId };
  try {
    const conversation = registry.ensureConversation("codex", artifactPath, "default");
    registry.upsert({ key, artifactPath, cwd, accountId: "default",
      launchProfile: emptyLaunchProfile({ cwd, readOnly: false, title: "Resume from keyed custody" }), status: "dead", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 2, protocolVersion: "v2",
        writerClaimEpoch: 4, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
      claimEpoch: 4, claimOwner: null, pendingAction: null });
    const wholeSnapshot = spyOn(registry, "readOnlySnapshot").mockImplementation(() => {
      throw new Error("structured recovery materialized the whole registry");
    });
    const admitted: number[] = [];
    try {
      const handoffs: string[] = [];
      let replacement: ReturnType<AgentRegistry["structuredRecoveryFacts"]>["entries"][string] | undefined;
      const recovery = recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id,
        acceptSuccessorClaim: key => {
          const entry = registry.structuredRecoveryFacts(key).entries[sessionKeyId(key)]!;
          expect(entry.claimEpoch).toBe(5);
          expect(entry.structuredHost?.writerClaimEpoch).toBe(5);
          handoffs.push(sessionKeyId(key));
        },
      }, {
        registry, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
        resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
        spawn: async (input) => {
          // The production spawn's resume claim, under the same writer admission.
          const claim = await registry.deliveryWriteOrBusy({ label: "registry.resume-claim" }, () => {
            input.resumeAdmission!.beforeClaim();
            return registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
          });
          if (!claim?.claimOwner) throw new Error("fixture resume claim is unavailable");
          if (boundary !== "current") {
            replacement = { ...claim,
              claimOwner: boundary === "owner" ? "replacement-owner" : claim.claimOwner,
              claimEpoch: claim.claimEpoch + (boundary === "epoch" ? 1 : 0),
              structuredHostOperationId: boundary === "operation" ? "replacement-launch" : claim.structuredHostOperationId,
              structuredHost: { ...claim.structuredHost!, writerClaimEpoch: claim.claimEpoch + (boundary === "writer" ? 1 : 0) },
            };
            registry.upsert(replacement);
            replacement = structuredClone(registry.structuredRecoveryFacts(key).entries[sessionKeyId(key)]);
            expect(replacement).toBeDefined();
          }
          input.resumeAdmission!.claimed(claim);
          admitted.push(claim.claimEpoch);
          return { ok: true, target: null, path: artifactPath, launchId: input.receipt.launchId, conversationId: conversation.id,
            launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
        }, requestDeliveryDrain: () => {},
      });
      if (boundary === "current") {
        expect(await recovery).toMatchObject({ spawned: true, conversationId: conversation.id });
        expect(admitted).toEqual([5]);
        expect(handoffs).toEqual([sessionKeyId(key)]);
      } else {
        await expect(recovery).rejects.toBeInstanceOf(DeliveryAdmissionRefusedError);
        expect(handoffs).toEqual([]);
        expect(admitted).toEqual([]);
        if (!replacement) throw new Error("fixture replacement was not persisted");
        expect(registry.structuredRecoveryFacts(key).entries[sessionKeyId(key)]).toEqual(replacement);
      }
      expect(wholeSnapshot).not.toHaveBeenCalled();
    } finally { wholeSnapshot.mockRestore(); }
  } finally { registry.close(); }
});

/* docs/design/delivery-progress-and-drain.md, P4/P9 and C5. */
test("an account authorization lost after the recovery's admission ends its launch off the loop, correlated, and starts nothing", async () => {
  const { sqliteRegistryFixture, registryLockHolder, whileRegistryWriterHeld } = await import("@/lib/agent/registryLockHolderFixture");
  const { blockingWaitDiagnostics, resetBlockingWaitsForTests } = await import("@/lib/blockingWaits");
  const lost = async (writerDeadlineMs?: number) => {
    const made = sqliteRegistryFixture("llv-recovery-authorization", writerDeadlineMs === undefined ? {} : { sqliteWriterDeadlineMs: writerDeadlineMs });
    const holder = registryLockHolder(made.sqliteFilename);
    const registry = made.registry;
    try {
      const sessionId = crypto.randomUUID();
      const cwd = path.join(made.root, sessionId);
      const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(artifactPath, "");
      const conversation = registry.ensureConversation("codex", artifactPath, "recovery-account");
      registry.upsert({
        key: { engine: "codex", sessionId }, artifactPath, cwd, accountId: "recovery-account",
        launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "dead", host: null,
        structuredHost: { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 4, protocolVersion: "v2",
          writerClaimEpoch: 3, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 3, claimOwner: null, pendingAction: null,
      });
      let launchId: string | null = null;
      const begin = registry.beginSpawnRequestAsync.bind(registry);
      registry.beginSpawnRequestAsync = (async (...args: Parameters<AgentRegistry["beginSpawnRequestAsync"]>) => {
        const begun = await begin(...args);
        if (begun.kind === "created") launchId = begun.receipt.launchId;
        /* Another process takes the writer lock right after the admission. */
        await holder.hold(600);
        return begun;
      }) as AgentRegistry["beginSpawnRequestAsync"];
      let authorizations = 0;
      let spawns = 0;
      resetBlockingWaitsForTests(() => {});
      const { value: outcome } = await whileRegistryWriterHeld(holder, () => recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
        registry,
        client: {} as RuntimeHostClient,
        transportAvailable: () => true,
        resolveAccount: () => ({ engine: "codex", accountId: "recovery-account", kind: "managed", home: path.join(cwd, "account"), transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
        ownership: {
          operationId: "recovery-authorization", revision: 1,
          owns: async () => true,
          releaseHost: async () => true,
          authorizeAccount: () => {
            authorizations += 1;
            if (authorizations > 1) throw new Error("the account is no longer allowed on this project");
          },
        },
        spawn: async () => { spawns += 1; throw new Error("no host may start"); },
      }).then(() => null, (error: unknown) => error), { release: writerDeadlineMs === undefined, alreadyHeld: false });
      const wait = blockingWaitDiagnostics().longest.find((sample) => sample.label === "spawn.fail");
      return { outcome, wait, spawns, launchId: launchId!, receipt: registry.snapshot().receipts[launchId!] };
    } finally {
      await holder.close();
      registry.close();
      made.cleanup();
    }
  };

  const ended = await lost();
  expect(ended.outcome).toBeInstanceOf(Error);
  expect((ended.outcome as Error).message).toContain("no longer allowed");

  expect(ended.wait).toMatchObject({ synchronous: false, operationId: `spawn_message_${ended.launchId}` });
  expect(ended.spawns).toBe(0);
  expect(ended.receipt).toMatchObject({ state: "failed", error: "structured recovery account is no longer allowed" });

  /* A refused acquisition changes nothing: the launch is left to the stale-launch convergence. */
  const refused = await lost(150);
  expect(refused.outcome).toBeInstanceOf(Error);

  expect(refused.spawns).toBe(0);
  expect(refused.receipt?.state).not.toBe("failed");
});

/* A host that outlived the Viewer owning its stdio across a release: its
   recorded owner process is gone while the engine still runs. Recovery used to
   hand it back as live, and the send that followed failed at once as
   `dead-host`. Every process here is a child this test started. */
function orphanFixtureChild() {
  return ownFixtureTree(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
}

function orphanHostFixture(engine: "claude" | "codex", options: {
  host: ReturnType<typeof captureProcessIdentity>;
  owner: ReturnType<typeof captureProcessIdentity>;
  activeTurnRef?: string | null;
  records?: string;
  sqlite?: boolean;
}) {
  const sessionId = crypto.randomUUID();
  const cwd = fs.mkdtempSync(path.join(sandbox, `orphan-${engine}-`));
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, options.records ?? "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined,
    options.sqlite ? { sqliteMode: "sqlite", sqliteFilename: path.join(cwd, "agent-registry.sqlite") } : { sqliteMode: "off" });
  const conversation = registry.ensureConversation(engine, artifactPath, "default");
  const key = { engine, sessionId } as const;
  registry.upsert({
    key, artifactPath, cwd, accountId: "default", launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: options.activeTurnRef ? "live" : "idle", host: null, claimEpoch: 1,
    claimOwner: `structured-host:${JSON.stringify(options.owner)}`, pendingAction: null,
    structuredHost: {
      kind: engine === "claude" ? "claude-broker" : "codex-app-server",
      endpoint: "stdio:orphaned", process: options.host, eventCursor: 5, protocolVersion: "fixture",
      writerClaimEpoch: 1, activeTurnRef: options.activeTurnRef ?? null, pendingAttention: [], activeFlags: [],
    },
  });
  let spawnCalls = 0;
  const dependencies = (now: number) => ({
    registry,
    client: {} as RuntimeHostClient,
    transportAvailable: () => true,
    park: () => null,
    now: () => now,
    orphanStop: { graceMs: 200, deadlineMs: 3_000 },
    resolveAccount: (): AccountContext => ({ engine, accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
    spawn: async (input: Parameters<NonNullable<Parameters<typeof recoverDeadStructuredConversation>[1]>["spawn"] & {}>[0]) => {
      spawnCalls += 1;
      return { ok: true as const, target: null, path: artifactPath, launchId: input.receipt.launchId, conversationId: conversation.id,
        launched: true, retrySafe: false, initialMessage: "delivered" as const, state: "settled" as const };
    },
  });
  return { registry, conversation, artifactPath, key, dependencies, spawnCalls: () => spawnCalls };
}

const ORPHAN_ADMITTED_AT = "2026-07-13T00:00:00.000Z";

test.each(["turn", "background", "native"] as const)("a surviving seat keeps its %s work beyond the orphan grace", async work => {
  const host = orphanFixtureChild();
  const viewer = orphanFixtureChild();
  const owner = captureProcessIdentity(viewer.pid!);
  await stopFixtureTree(viewer);
  const identity = captureProcessIdentity(host.pid!);
  const record = work === "background" ? {
    type: "user", timestamp: ORPHAN_ADMITTED_AT,
    message: { role: "user", content: [{ tool_use_id: "fixture-job", type: "tool_result", content: "Command running in background with ID: seatjob." }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "seatjob" },
  } : { type: "assistant", timestamp: ORPHAN_ADMITTED_AT,
    message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Read", id: "fixture-tool" }] } };
  const f = orphanHostFixture("claude", { host: identity, owner, activeTurnRef: work === "turn" ? "seat-turn" : null,
    records: JSON.stringify(record) + "\n" });
  try {
    const project = "seat-survivor-" + work;
    beginOrchestratorSeatIntent({ project, clientRequestId: project, mandate: "coordinate work", mode: "existing" });
    completeOrchestratorSeatIntent({ project, clientRequestId: project, conversationId: f.conversation.id, path: f.artifactPath });
    const request = { path: f.artifactPath, conversationId: f.conversation.id, admittedAt: ORPHAN_ADMITTED_AT };
    const now = Date.parse(ORPHAN_ADMITTED_AT);
    for (const at of [now, now + 2 * ORPHANED_HOST_IN_FLIGHT_GRACE_MS]) {
      await expect(recoverDeadStructuredConversation(request, f.dependencies(at))).rejects.toBeInstanceOf(StructuredOrphanGraceError);
      expect(processIdentityStatus(identity)).toBe("alive");
      expect(f.spawnCalls()).toBe(0);
    }
    // A disconnected stream can also publish a terminal row over the
    // same live process. The claim retry must respect the same work.
    f.registry.upsert({ ...f.registry.hostEntry(f.key)!, status: "dead" });
    expect(await stopTerminalStructuredOrphan(f.registry, f.key)).toBeFalse();
    expect(processIdentityStatus(identity)).toBe("alive");
    await stopFixtureTree(host);
    await expect(recoverDeadStructuredConversation(request, f.dependencies(now + 600_000))).resolves.toMatchObject({ spawned: true });
    expect(f.spawnCalls()).toBe(1);
  } finally {
    f.registry.close();
    if (host.exitCode === null && host.signalCode === null) await stopFixtureTree(host);
  }
});

test.each(["designation", "new work"] as const)("orphan stop checks again before signalling after %s", async change => {
  const host = orphanFixtureChild();
  const viewer = orphanFixtureChild();
  const owner = captureProcessIdentity(viewer.pid!);
  await stopFixtureTree(viewer);
  const identity = captureProcessIdentity(host.pid!);
  const f = orphanHostFixture("claude", { host: identity, owner, records: JSON.stringify({
    type: "assistant", timestamp: ORPHAN_ADMITTED_AT,
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
  }) + "\n" });
  try {
    const project = "seat-stop-race-" + (change === "designation" ? "start" : "work");
    const designate = () => {
      beginOrchestratorSeatIntent({ project, clientRequestId: project, mandate: "coordinate work", mode: "existing" });
      completeOrchestratorSeatIntent({ project, clientRequestId: project, conversationId: f.conversation.id, path: f.artifactPath });
    };
    if (change === "new work") designate();
    let changed = false;
    const stop = await stopOrphanedStructuredHost(f.registry, f.key, {
      now: () => Date.parse(ORPHAN_ADMITTED_AT), admittedAt: ORPHAN_ADMITTED_AT, graceMs: 0, refusedHoldMs: 100,
      recheck: () => {
        if (change === "designation") designate();
        else fs.appendFileSync(f.artifactPath, JSON.stringify({ type: "api-request", id: "another" }) + "\n");
        changed = true;
      },
    });
    expect(changed).toBeTrue();
    expect(stop.state).toBe("refused");
    expect(processIdentityStatus(identity)).toBe("alive");
  } finally {
    await stopFixtureTree(host);
    f.registry.close();
  }
});

test.each(["same", "successor", "unverified"] as const)("resume cleanup keeps the exact writer fence (%s)", async scenario => {
  const waiter = orphanFixtureChild();
  const owner = captureProcessIdentity(process.pid);
  const f = orphanHostFixture("claude", { host: owner, owner, sqlite: true });
  const { registry, key, artifactPath } = f;
  try {
    const entry = registry.hostEntry(key)!;
    registry.upsert({ ...entry, status: "dead", structuredHost: { ...entry.structuredHost!, process: null }, claimOwner: null });
    const begun = registry.beginSpawnRequest({ engine: "claude", cwd: entry.cwd, transport: "structured",
      purpose: "resume-successor", expectedArtifactPath: artifactPath, conversationId: f.conversation.id,
      accountId: "default", launchProfile: emptyLaunchProfile({ cwd: entry.cwd, title: "Restore the seat" }) });
    if (begun.kind !== "created") throw new Error("expected a resume");
    const id = begun.receipt.launchId;
    const claim = registry.claimStructuredHost(key, owner, { allowUnhosted: true })!;
    registry.beginStructuredHostSetup(id, owner, Date.parse(ORPHAN_ADMITTED_AT));
    registry.recordStructuredHostSetupWaiter(id, owner, captureProcessIdentity(waiter.pid!));
    await registry.failStructuredSpawnOffLoop(id, "fixture setup stopped", {
      releaseSetupOwner: owner, resumeClaimEpoch: claim.claimEpoch,
      setupCleanupEvidence: { cleanupIncomplete: true, cleanupUnresolvedPids: [waiter.pid!],
        ...(scenario === "unverified" ? { cleanupTreeUnverified: true } : {}) },
    });
    const reconcile = () => registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    await reconcile();
    expect(registry.spawnReceipt(id)?.hostSetup?.cleanupConfirmed).toBeUndefined();
    expect(registry.claimStructuredHost(key, owner)).toBeNull();
    expect(registryHostEvidence(registry.hostEntry(key), livenessProbe()).state).toBe("gone");
    // A root that may still run can still be stopped and proven gone.
    expect(registry.resumeFencedUntilReboot(key)).toBeNull();
    if (scenario === "successor") {
      expect(registry.releaseStructuredHostClaim(key, claim.claimOwner!, claim.claimEpoch)).toBeTrue();
      expect(registry.claimStructuredHost(key, owner)?.claimEpoch).toBe(claim.claimEpoch + 1);
    }
    await stopFixtureTree(waiter);
    await reconcile();
    expect(registry.spawnReceipt(id)?.hostSetup?.cleanupConfirmed).toBe(scenario === "unverified" ? undefined : true);
    expect(registry.hostEntry(key)?.claimOwner).toBe(scenario === "same" ? null : claim.claimOwner);
    expect(!!registry.claimStructuredHost(key, owner)).toBe(scenario === "same");
    // Only the unprovable tree holds the claim for the rest of this boot.
    // The successor's claim is its own and the same writer's was released.
    expect(registry.resumeFencedUntilReboot(key)).toBe(scenario === "unverified"
      ? "an earlier resume of this session failed and its processes cannot be proven gone until the machine restarts" : null);
  } finally {
    if (waiter.exitCode === null && waiter.signalCode === null) await stopFixtureTree(waiter);
    registry.close();
  }
});

test.each(["claude", "codex"] as const)("a %s host whose owner process is gone is stopped and resumed, never handed back as live", async engine => {
  const host = orphanFixtureChild();
  const ended = orphanFixtureChild();
  const owner = captureProcessIdentity(ended.pid!);
  await stopFixtureTree(ended);
  const hostIdentity = captureProcessIdentity(host.pid!);
  const fixture = orphanHostFixture(engine, { host: hostIdentity, owner });
  try {
    const result = await recoverDeadStructuredConversation({
      path: fixture.artifactPath, conversationId: fixture.conversation.id, admittedAt: ORPHAN_ADMITTED_AT,
    }, fixture.dependencies(Date.parse(ORPHAN_ADMITTED_AT)));
    expect(result).toMatchObject({ conversationId: fixture.conversation.id, spawned: true });
    expect(fixture.spawnCalls()).toBe(1);
    expect(processIdentityStatus(hostIdentity)).toBe("dead");
  } finally {
    fixture.registry.close();
    await stopFixtureTree(host);
  }
});

test.each([
  ["claude", "background shell"],
  ["claude", "busy turn"],
  ["codex", "busy turn"],
] as const)("a %s orphan with a %s is held through its grace, then stopped and resumed", async (engine, work) => {
  const host = orphanFixtureChild();
  const ended = orphanFixtureChild();
  const owner = captureProcessIdentity(ended.pid!);
  await stopFixtureTree(ended);
  const hostIdentity = captureProcessIdentity(host.pid!);
  const shellStarted = {
    type: "user", timestamp: "2026-07-12T23:59:50.000Z",
    message: { role: "user", content: [{ tool_use_id: "toolu_orphan_shell", type: "tool_result", content: "Command running in background with ID: orphanshell." }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "orphanshell" },
  };
  const fixture = orphanHostFixture(engine, {
    host: hostIdentity, owner,
    activeTurnRef: work === "busy turn" ? "turn-cut-by-handover" : null,
    records: work === "background shell" ? `${JSON.stringify(shellStarted)}\n` : "",
  });
  const admitted = Date.parse(ORPHAN_ADMITTED_AT);
  const request = { path: fixture.artifactPath, conversationId: fixture.conversation.id, admittedAt: ORPHAN_ADMITTED_AT };
  try {
    const held = recoverDeadStructuredConversation(request, fixture.dependencies(admitted));
    await expect(held).rejects.toBeInstanceOf(StructuredOrphanGraceError);
    await expect(held).rejects.toThrow("in-flight work");
    const stillHeld = recoverDeadStructuredConversation(request, fixture.dependencies(admitted + ORPHANED_HOST_IN_FLIGHT_GRACE_MS - 1));
    await expect(stillHeld).rejects.toBeInstanceOf(StructuredOrphanGraceError);
    expect(processIdentityStatus(hostIdentity)).not.toBe("dead");
    expect(fixture.spawnCalls()).toBe(0);
    expect(fixture.registry.readOnlySnapshot().entries[sessionKeyId(fixture.key)]?.structuredHost?.process).toEqual(hostIdentity);

    const result = await recoverDeadStructuredConversation(request, fixture.dependencies(admitted + ORPHANED_HOST_IN_FLIGHT_GRACE_MS));
    expect(result).toMatchObject({ conversationId: fixture.conversation.id, spawned: true });
    expect(fixture.spawnCalls()).toBe(1);
    expect(processIdentityStatus(hostIdentity)).toBe("dead");
  } finally {
    fixture.registry.close();
    await stopFixtureTree(host);
  }
});

/* A send queued behind a busy turn before the handover reaches recovery long
   after its admission. Its grace counts from the first durable observation of
   the orphan with work in flight, so it never collapses to zero, and the
   recorded observation is what a later call, in this Viewer or its
   successor, reads back. */
test.each(["claude", "codex"] as const)("a %s orphan first seen long after the send's admission still gets its whole grace", async engine => {
  const host = orphanFixtureChild();
  const ended = orphanFixtureChild();
  const owner = captureProcessIdentity(ended.pid!);
  await stopFixtureTree(ended);
  const hostIdentity = captureProcessIdentity(host.pid!);
  const fixture = orphanHostFixture(engine, { host: hostIdentity, owner, activeTurnRef: "turn-cut-by-handover" });
  const firstSeen = Date.parse(ORPHAN_ADMITTED_AT) + 10 * 60_000;
  const until = new Date(firstSeen + ORPHANED_HOST_IN_FLIGHT_GRACE_MS).toISOString();
  const request = { path: fixture.artifactPath, conversationId: fixture.conversation.id, admittedAt: ORPHAN_ADMITTED_AT };
  try {
    const held = recoverDeadStructuredConversation(request, fixture.dependencies(firstSeen));
    await expect(held).rejects.toBeInstanceOf(StructuredOrphanGraceError);
    await expect(held).rejects.toThrow(until);
    expect(processIdentityStatus(hostIdentity)).not.toBe("dead");

    // A second registry handle on the same files stands in for a successor Viewer.
    const successor = new AgentRegistry(fixture.registry.filename, undefined, undefined, { sqliteMode: "off" });
    try {
      const later = recoverDeadStructuredConversation(request, { ...fixture.dependencies(firstSeen + 60_000), registry: successor });
      await expect(later).rejects.toThrow(until);
    } finally { successor.close(); }
    expect(processIdentityStatus(hostIdentity)).not.toBe("dead");
    expect(fixture.spawnCalls()).toBe(0);

    const result = await recoverDeadStructuredConversation(request, fixture.dependencies(firstSeen + ORPHANED_HOST_IN_FLIGHT_GRACE_MS));
    expect(result).toMatchObject({ conversationId: fixture.conversation.id, spawned: true });
    expect(fixture.spawnCalls()).toBe(1);
    expect(processIdentityStatus(hostIdentity)).toBe("dead");
  } finally {
    fixture.registry.close();
    await stopFixtureTree(host);
  }
});

test.each(["claude", "codex"] as const)("a %s host whose owner process runs is never stopped by recovery", async engine => {
  const host = orphanFixtureChild();
  const ownerChild = orphanFixtureChild();
  const hostIdentity = captureProcessIdentity(host.pid!);
  const fixture = orphanHostFixture(engine, { host: hostIdentity, owner: captureProcessIdentity(ownerChild.pid!) });
  try {
    const result = await recoverDeadStructuredConversation({
      path: fixture.artifactPath, conversationId: fixture.conversation.id, admittedAt: ORPHAN_ADMITTED_AT,
    }, fixture.dependencies(Date.parse(ORPHAN_ADMITTED_AT) + 24 * 60 * 60_000));
    expect(result).toMatchObject({ conversationId: fixture.conversation.id, spawned: false });
    expect(fixture.spawnCalls()).toBe(0);
    expect(processIdentityStatus(hostIdentity)).not.toBe("dead");
    expect(fixture.registry.readOnlySnapshot().entries[sessionKeyId(fixture.key)]?.structuredHost?.process).toEqual(hostIdentity);
  } finally {
    fixture.registry.close();
    await Promise.all([stopFixtureTree(host), stopFixtureTree(ownerChild)]);
  }
});

/* A seat's engine that outlived a service restart. Its turn ended after its
   owner died, so the row still names that turn and nothing will ever clear it. */
const SEAT_SHELL = [
  { type: "assistant", uuid: "shell-call", timestamp: "2026-07-12T23:58:00.000Z", message: { role: "assistant", model: "claude", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu_seat_shell", name: "Bash", input: { command: "while sleep 5; do :; done", description: "Watch the nightly queue", run_in_background: true } }] } },
  { type: "user", uuid: "shell-result", timestamp: "2026-07-12T23:58:01.000Z",
    message: { role: "user", content: [{ tool_use_id: "toolu_seat_shell", type: "tool_result", content: "Command running in background with ID: seatshell." }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "seatshell" } },
];
const SEAT_TURN_END = { type: "assistant", uuid: "turn-end", timestamp: "2026-07-12T23:59:00.000Z",
  message: { role: "assistant", model: "claude", stop_reason: "end_turn", content: [{ type: "text", text: "Watching." }] } };
const SEAT_EARLIER_END = { ...SEAT_TURN_END, uuid: "earlier-end", timestamp: "2026-07-12T23:50:00.000Z" };
const SEAT_BACKGROUND_WAIT_MS = 2 * 60_000;

async function orphanedSeatFixture(name: string, options: { records: unknown[]; activeTurnRef: string | null; tail?: string }) {
  const host = orphanFixtureChild();
  const viewer = orphanFixtureChild();
  const owner = captureProcessIdentity(viewer.pid!);
  await stopFixtureTree(viewer);
  const identity = captureProcessIdentity(host.pid!);
  const f = orphanHostFixture("claude", { host: identity, owner, activeTurnRef: options.activeTurnRef,
    records: options.records.map(record => `${JSON.stringify(record)}\n`).join("") + (options.tail ?? "") });
  const project = `orphaned-seat-${name}`;
  beginOrchestratorSeatIntent({ project, clientRequestId: project, mandate: "coordinate work", mode: "existing" });
  completeOrchestratorSeatIntent({ project, clientRequestId: project, conversationId: f.conversation.id, path: f.artifactPath });
  return { ...f, identity, request: { path: f.artifactPath, conversationId: f.conversation.id, admittedAt: ORPHAN_ADMITTED_AT },
    obligations: () => readInterruptionObligations(interruptionObligationDirectory(f.registry.filename)),
    cleanup: async () => { f.registry.close(); if (host.exitCode === null && host.signalCode === null) await stopFixtureTree(host); } };
}

function hostLedger(sessionId: string, events: Array<Record<string, unknown>>) {
  const store = new FileRuntimeEventStore();
  events.forEach((event, index) => store.append(sessionId, { ...event, seq: index + 1 } as RuntimeEvent));
}
const ledgerFrame = (record: unknown, turnId: string | null) => ({ kind: "item", turnId, phase: "completed", item: record });

test.each([
  ["native", "3f0c1d52-turn", "ledger"], ["native", "3f0c1d52-turn", "no ledger"], ["background", "claude-background:9b1e", "ledger"],
] as const)("a seat whose owner is gone is not held by a stale %s turn ref (%s, %s)", async (name, turnRef, ledger) => {
  const f = await orphanedSeatFixture(`stale-${name}-${ledger.replace(" ", "-")}`, { activeTurnRef: turnRef, records: [SEAT_EARLIER_END, SEAT_TURN_END] });
  try {
    if (ledger === "ledger") hostLedger(f.key.sessionId, [ledgerFrame(SEAT_EARLIER_END, null), { kind: "turn-started", turnId: turnRef }]);
    await expect(recoverDeadStructuredConversation(f.request, f.dependencies(Date.parse(ORPHAN_ADMITTED_AT)))).resolves.toMatchObject({ spawned: true });
    expect(processIdentityStatus(f.identity)).toBe("dead");
    expect(await f.obligations()).toEqual([]);
  } finally { await f.cleanup(); }
});

test.each([["agent", "seat-turn"], ["operator", "seat-turn"], ["agent", null]] as const)(
  "a seat left with only a background shell waits two minutes from its first observation (%s message, turn ref %p)", async (sender, turnRef) => {
  const f = await orphanedSeatFixture(`wait-${sender}-${turnRef}`, { activeTurnRef: turnRef, records: [...SEAT_SHELL, SEAT_TURN_END] });
  const observed = Date.parse(ORPHAN_ADMITTED_AT);
  const until = new Date(observed + SEAT_BACKGROUND_WAIT_MS).toISOString();
  const origin = sender === "agent" ? { kind: "agent" as const, role: "builder" } : { kind: "operator" as const };
  try {
    await expect(recoverDeadStructuredConversation({ ...f.request, origin }, f.dependencies(observed))).rejects.toThrow(until);
    // A later pass, a send admitted since and a restarted Viewer all read the first observation back.
    const successor = new AgentRegistry(f.registry.filename, undefined, undefined, { sqliteMode: "off" });
    try {
      const last = observed + SEAT_BACKGROUND_WAIT_MS - 1;
      const held = recoverDeadStructuredConversation({ ...f.request, origin, operationId: "a-later-send", admittedAt: new Date(last).toISOString() },
        { ...f.dependencies(last), registry: successor });
      await expect(held).rejects.toBeInstanceOf(StructuredOrphanGraceError);
      await expect(held).rejects.toThrow(until);
    } finally { successor.close(); }
    expect(processIdentityStatus(f.identity)).toBe("alive");
    expect(f.spawnCalls()).toBe(0);
    expect(await f.obligations()).toEqual([]);

    await expect(recoverDeadStructuredConversation({ ...f.request, origin }, { ...f.dependencies(observed + SEAT_BACKGROUND_WAIT_MS),
      deliverCutNotice: async () => {} })).resolves.toMatchObject({ spawned: true });
    expect(processIdentityStatus(f.identity)).toBe("dead");
    expect(f.spawnCalls()).toBe(1);
    // Owed before the engine ended, so a Viewer that died here still sends it.
    expect(await f.obligations()).toMatchObject([{ state: "owed", conversationId: f.conversation.id,
      checkpoint: { backgroundTasks: ["background task seatshell"] }, seat: { project: `orphaned-seat-wait-${sender}-${turnRef}` } }]);
  } finally { await f.cleanup(); }
});

test("the resumed seat is told once which background commands were cut, by their descriptions", async () => {
  const f = await orphanedSeatFixture("notice", { activeTurnRef: "seat-turn", records: [...SEAT_SHELL, SEAT_TURN_END] });
  const journal = new RuntimeJournal(path.join(path.dirname(f.artifactPath), "runtime.sqlite"), { structuredHosts: true });
  const client = {
    append: async (event: Parameters<RuntimeJournal["append"]>[0]) => journal.append(event),
    producerCursor: async () => 0, snapshot: async () => journal.snapshot(),
    readSession: async (identity: Parameters<RuntimeJournal["readSession"]>[0]) => journal.readSession(identity),
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => journal.executeOperation(command),
    effectBatch: async (kinds: string[], after: number) => journal.effectBatch(100, kinds, after),
    operationStatus: async (id: string) => journal.operationResult(id),
    transitionOperation: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => journal.transitionOperation(...args),
  } as unknown as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const successor = captureProcessIdentity(process.pid);
  const base = f.dependencies(Date.parse(ORPHAN_ADMITTED_AT));
  const engineColumns = f.registry.hostEntry(f.key)!.structuredHost!;
  const recoverAt = (now: number) => recoverDeadStructuredConversation(f.request, { ...f.dependencies(now), client,
    spawn: async input => {
      const columns = { ...engineColumns, endpoint: "stdio:resumed", process: successor, activeTurnRef: null };
      const claim = f.registry.claimStructuredHost(f.key, successor, { allowUnhosted: true, setupHost: { ...columns, process: null } })!;
      f.registry.setStructuredHostClaimed(f.key, { ...columns, writerClaimEpoch: claim.claimEpoch }, "idle", claim.claimOwner!, claim.claimEpoch);
      const host = Object.assign(new FakeEngineHost(ledger, { status: "idle", sessionKey: f.key.sessionId, endpoint: columns.endpoint, pid: successor.pid,
        processStartIdentity: successor.startIdentity, eventCursor: 5, protocolVersion: "fixture", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
      { setWriterFence: () => {}, onStateChange: () => () => {} });
      await publishStructuredDeliveryHost({ key: f.key, host, writerEpoch: claim.claimEpoch } as never, async () => true);
      return base.spawn(input);
    } });
  const notices = () => ledger.writes.filter(write => write.text?.includes("background work you started was still running"));
  try {
    await bindStructuredDeliveryQueue([], { registry: f.registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
    const observed = Date.parse(ORPHAN_ADMITTED_AT);
    await expect(recoverAt(observed)).rejects.toBeInstanceOf(StructuredOrphanGraceError);
    await expect(recoverAt(observed + SEAT_BACKGROUND_WAIT_MS)).resolves.toMatchObject({ spawned: true });
    for (let turn = 0; turn < 200 && notices().length === 0; turn += 1) { await kickStructuredDeliveryQueue(); await Bun.sleep(10); }
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain('background task seatshell was "Watch the nightly queue"');
    for (let turn = 0; turn < 200 && (await f.obligations())[0]?.state === "owed"; turn += 1) await Bun.sleep(10);
    expect((await f.obligations()).map(obligation => obligation.state)).not.toContain("owed");

    // Another resume of the same conversation finds nothing left to tell.
    const { deliverOrphanedSeatCut } = await import("./orphanedSeatCut");
    await deliverOrphanedSeatCut(f.registry, client, f.key);
    await kickStructuredDeliveryQueue();
    expect(notices()).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { client: null });
    await f.cleanup(); journal.close();
  }
});

test("a stop refused before its first signal owes the seat no notice", async () => {
  const f = await orphanedSeatFixture("withdrawn", { activeTurnRef: "seat-turn", records: [...SEAT_SHELL, SEAT_TURN_END] });
  try {
    const stop = await stopOrphanedStructuredHost(f.registry, f.key, {
      now: () => Date.parse(ORPHAN_ADMITTED_AT), admittedAt: ORPHAN_ADMITTED_AT, graceMs: 0, refusedHoldMs: 100,
      recheck: () => fs.appendFileSync(f.artifactPath, `${JSON.stringify({ type: "user", message: { role: "user", content: "<task-notification>" } })}\n`),
    });
    expect(stop.state).toBe("refused");
    expect(processIdentityStatus(f.identity)).toBe("alive");
    expect(await f.obligations()).toEqual([]);
  } finally { await f.cleanup(); }
});

/* #5133 holds: everything here passes before and after the bounded wait. */
test.each(["cut mid-tool", "turn the engine has not written about", "unanswered permission", "unreadable transcript", "unreadable background work", "unreadable ledger"] as const)(
  "an orphaned seat keeps its engine through %s", async work => {
  const f = await orphanedSeatFixture(`kept-${work.replaceAll(" ", "-")}`, {
    activeTurnRef: "seat-turn",
    records: work === "cut mid-tool" ? [...SEAT_SHELL, SEAT_TURN_END, { type: "user", uuid: "next", timestamp: "2026-07-12T23:59:10.000Z", message: { role: "user", content: "go on" } },
      { type: "assistant", uuid: "open-call", timestamp: "2026-07-12T23:59:11.000Z", message: { role: "assistant", model: "claude", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_open", name: "Read", input: {} }] } }]
      : work === "turn the engine has not written about" ? [SEAT_EARLIER_END]
        : [...SEAT_SHELL, SEAT_TURN_END],
    ...(work === "unreadable transcript" ? { tail: '{"type":"assistant","mess' } : {}),
  });
  try {
    if (work === "turn the engine has not written about") hostLedger(f.key.sessionId, [ledgerFrame(SEAT_EARLIER_END, null), { kind: "turn-started", turnId: "seat-turn" }]);
    if (work === "unreadable ledger") {
      hostLedger(f.key.sessionId, [{ kind: "turn-started", turnId: "seat-turn" }]);
      const directory = statePath("structured-host-events");
      const file = fs.readdirSync(directory).map(name => path.join(directory, name)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]!;
      fs.appendFileSync(file, "not a record\n");
    }
    if (work === "unreadable background work") {
      const text = fs.readFileSync(f.artifactPath, "utf8").split("\n");
      fs.writeFileSync(f.artifactPath, ['{"backgroundTaskId": broken', ...text].join("\n"));
    }
    if (work === "unanswered permission") {
      const entry = f.registry.hostEntry(f.key)!;
      f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, pendingAttention: ["permission-1"] } });
    }
    const now = Date.parse(ORPHAN_ADMITTED_AT);
    for (const at of [now, now + SEAT_BACKGROUND_WAIT_MS, now + 60 * 60_000]) {
      await expect(recoverDeadStructuredConversation(f.request, f.dependencies(at))).rejects.toBeInstanceOf(StructuredOrphanGraceError);
      expect(processIdentityStatus(f.identity)).toBe("alive");
    }
    expect(f.spawnCalls()).toBe(0);
  } finally { await f.cleanup(); }
});

test.each(["background shell", "open turn"] as const)("resuming an orphaned seat with a %s says why it waits and when it is tried again", async work => {
  const f = await orphanedSeatFixture(`resume-${work.replace(" ", "-")}`, { activeTurnRef: "seat-turn",
    records: work === "background shell" ? [...SEAT_SHELL, SEAT_TURN_END] : [SEAT_SHELL[0]] });
  const observed = Date.parse(ORPHAN_ADMITTED_AT);
  const resumeAt = (now: number) => dispatchStructuredControl({ path: "", conversationId: f.conversation.id, action: "resume" }, {
    registry: f.registry, enabled: () => true, now: () => now, republish: async () => false, kick: () => {}, onResumed: () => {},
    recover: request => recoverDeadStructuredConversation(request, { ...f.dependencies(now), deliverCutNotice: async () => {} }),
  });
  try {
    const waiting = await resumeAt(observed);
    const retryAt = new Date(observed + (work === "background shell" ? SEAT_BACKGROUND_WAIT_MS : ORPHANED_HOST_IN_FLIGHT_GRACE_MS)).toISOString();
    expect(waiting).toMatchObject({ status: 503, body: { code: "orphaned-host-waiting", retryable: true, retryAt } });
    const error = (waiting!.body as { error: string }).error;
    expect(error).toContain(retryAt);
    expect(error).toContain(work === "background shell" ? "background task seatshell" : "a turn not proven finished");
    if (work === "open turn") return;
    expect(await resumeAt(Date.parse(retryAt))).toMatchObject({ status: 200, body: { outcome: "resumed", spawned: true } });
    expect(processIdentityStatus(f.identity)).toBe("dead");
  } finally { await f.cleanup(); }
});
