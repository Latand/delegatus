import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import * as seats from "@/lib/orchestrator/seats";
import * as pipelineState from "@/lib/state/sqliteStateStore";
import { loadPipelines, savePipelines } from "@/lib/pipelines/store";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { HOT_STATE_BACKEND, HOT_STATE_RELEASE_REVISION_ENV, markHotStateActivationReady, markViewerReleaseReady, publishHotStateAuthority, readHotStateAuthority } from "@/lib/state/hotStateAuthority";
import { classifyStructuredHostStartupError } from "@/lib/viewerInstrumentation";
import { candidateHandoffAdopted, candidateHandoffAtFence } from "@/runtime-host/candidateLiveHandoff";
import { artifactKey } from "@/runtime-host/deploymentArtifacts";
import { RuntimeJournal } from "@/runtime-host/journal";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { RUNTIME_DELIVERY_DISCARDED_REASON } from "./contracts";
import { hasOpenStartupOperation } from "./deploymentLedger";
import { NativeCodexQueue } from "./nativeCodexQueue";
import { FakeAppServer, MemoryEventStore, fakeSpawn } from "./codexAppServerHost.fixture";
import { managedListenerHandoff } from "./managedListenerHandoff";
import { createFakeDeliveryLedger, FakeEngineHost } from "./fixtures/fakeEngineHost";
import { adoptCodexRegistryHosts } from "./registry";
import { adoptStructuredHostsAtStartup } from "./startup";
import { activeSeat, addStructuredRestartConversation, projectHostedRestart, recipientDispatchPipeline, runtimeJournalClient } from "./startupRecipient.fixture";
import { startupRowRetries } from "./startupRowRetries";
import { bindStructuredDeliveryQueue, hasStructuredDeliveryHost } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";

test.skipIf(process.platform === "win32").each([
  "current", "already-ready", "paused", "other-epoch", "other-writer", "other-release", "unfenced",
  "deferred", "missing-socket", "lost-socket", "normal-boot", "retry", "second-pass", "retry-failed",
  "dead-owner", "unknown-owner", "live-owner", "other-namespace", "guarded-pause", "settled-send", "missing-launch",
  "interrupted-claim", "interrupted-publication", "replaced-socket", "completed-promotion", "different-candidate", "ledger-retry", "late-pass", "active-seat",
  "incoming", "incoming-retry", "incoming-discard", "incoming-seat", "discarded-operation", "discard-during-bind",
  "paused-queued", "guarded-queued", "active-seat-retry", "intervening-reconnect", "passive-reconnect",
  "overlapping-claim", "overlapping-release", "custom-journal", "settled-at-claim",
  "active-interrupted-claim", "passive-interrupted-claim",
  "incoming-earlier", "incoming-other-head",
  "paused-backoff", "paused-resolved", "claim-backoff", "claim-resolved", "paused-resolved-failure",
  "socket-returns", "socket-returns-on-retry", "settled-during-bind", "running-during-bind", "incoming-settled",
  "incoming-missing-socket", "link-during-bind",
  "native-exited", "paused-native-exited", "seat-revoked", "writer-revoked", "release-revoked", "discard-before-boot",
  "direct-only", "direct-followup", "direct-paused", "direct-other-head", "direct-incoming",
  "accepted-no-ack", "accepted-uncertain", "accepted-mismatch", "accepted-paused", "accepted-incoming",
  "queued-revocation", "incoming-revocation",
  "direct-paused-session", "direct-paused-path-incoming", "direct-parked-failed", "direct-parked-decision",
  "direct-parked-answered", "direct-parked-failed-incoming", "direct-cutoff", "direct-cutoff-incoming",
  "accepted-delete-race", "accepted-update-race",
  "replaced-queued", "namespace-queued", "direct-switch-hold", "direct-switch-hold-incoming",
  "direct-drain-active", "direct-drain-paused", "direct-drain-paused-path",
  "direct-drain-settled", "direct-drain-repair", "direct-drain-unreadable", "direct-drain-paused-passed",
] as const)(
  "managed update reconnects an idle pipeline socket without resuming the turn (%s)", async scenario => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "listener-"));
    const socket = path.join(directory, "rpc.sock");
    const server = net.createServer(client => { client.on("error", () => {}); client.end(); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    fs.chmodSync(socket, 0o600);
    const oldRetry = scenario.includes("backoff") || scenario.includes("resolved");
    const retry = scenario === "retry" || scenario === "retry-failed" || scenario === "paused-resolved-failure";
    const becameLive = scenario === "active-interrupted-claim" || scenario === "passive-interrupted-claim";
    const rejected = scenario === "replaced-queued" || scenario === "namespace-queued";
    const switchHold = scenario.startsWith("direct-switch-hold");
    const interrupted = becameLive || scenario.startsWith("claim-") || ["interrupted-claim", "replaced-socket", "replaced-queued", "completed-promotion"].includes(scenario);
    const intervening = scenario === "intervening-reconnect" || scenario === "passive-reconnect";
    const revoked = scenario === "seat-revoked" || scenario === "writer-revoked" || scenario === "release-revoked";
    const staleDelivery = scenario === "discard-before-boot";
    const exited = scenario === "native-exited" || scenario === "paused-native-exited";
    const rotation = scenario === "queued-revocation" || scenario === "incoming-revocation";
    const changingHead = scenario === "accepted-delete-race" || scenario === "accepted-update-race";
    const seat = changingHead || rotation || revoked || scenario === "active-seat" || scenario === "active-seat-retry" || scenario === "intervening-reconnect"
      || scenario === "active-interrupted-claim";
    const pipelineChanged = scenario === "settled-during-bind" || scenario === "link-during-bind";
    const accepted = scenario.startsWith("accepted-");
    const drain = scenario.startsWith("direct-drain-");
    const add = scenario === "direct-drain-repair" || scenario === "direct-drain-unreadable";
    const weakReference = (drain && !add) || scenario === "direct-paused-session" || scenario === "direct-paused-path-incoming";
    const parked = scenario.startsWith("direct-parked-");
    const cutoff = scenario.startsWith("direct-cutoff");
    const accountId = cutoff ? "guarded-account" : null;
    const passiveAttempt = weakReference || scenario === "direct-parked-answered";
    const direct = scenario.startsWith("direct-") || accepted;
    const runningStage = pipelineChanged || scenario === "running-during-bind" || scenario === "native-exited"
      || (direct && scenario !== "direct-paused" && scenario !== "accepted-paused");
    const socketRetry = scenario === "socket-returns-on-retry";
    const queued = rejected || direct || exited || scenario === "paused-queued" || scenario === "guarded-queued" || scenario === "socket-returns" || socketRetry || runningStage;
    const interruptPublication = scenario === "interrupted-publication" || scenario === "active-seat-retry";
    const earlier = scenario === "incoming-earlier" || scenario === "incoming-other-head" || (direct && scenario.endsWith("-incoming"))
      || scenario === "accepted-incoming" || scenario === "incoming-revocation";
    const incomingDiscard = earlier || scenario === "incoming-discard" || scenario === "incoming-seat";
    const incomingSettled = scenario === "incoming-settled";
    const incomingMissing = scenario === "incoming-missing-socket";
    const incoming = scenario === "incoming" || scenario === "incoming-retry" || incomingDiscard || incomingSettled || incomingMissing;
    const overlap = scenario === "overlapping-claim" || scenario === "overlapping-release";
    const settleAtClaim = scenario === "settled-at-claim";
    const useSqlite = revoked || staleDelivery || retry || interrupted || interruptPublication || incoming || intervening || overlap || settleAtClaim || queued;
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: useSqlite ? "sqlite" : "off" });
    const customJournal = scenario === "custom-journal";
    const defaultPath = path.join(directory, "runtime-events.sqlite");
    const journalPath = customJournal ? path.join(directory, "other.sqlite") : defaultPath;
    if (customJournal) new RuntimeJournal(defaultPath, { structuredHosts: true }).close();
    const journal = new RuntimeJournal(journalPath, { structuredHosts: true });
    const sessionId = randomUUID();
    const key = { engine: "codex" as const, sessionId };
    const id = `codex:${sessionId}`;
    const identity = captureProcessIdentity(process.pid);
    const endpoint = `codex-unix:${socket}`;
    const ledger = createFakeDeliveryLedger();
    const previousRevision = process.env[HOT_STATE_RELEASE_REVISION_ENV];
    const previousState = process.env.LLV_STATE_DIR;
    const previousJournal = process.env.LLV_RUNTIME_JOURNAL;
    if (customJournal) process.env.LLV_RUNTIME_JOURNAL = journalPath;
    else delete process.env.LLV_RUNTIME_JOURNAL;
    process.env.LLV_STATE_DIR = directory;
    let releases = 0;
    const host = Object.assign(new FakeEngineHost(ledger, {
      status: "idle", sessionKey: sessionId, endpoint, pid: process.pid,
      processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fake-v1",
      activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
    }), { setWriterFence: () => {}, onStateChange: () => () => {}, release: async () => { releases++; }, detachForViewerRestart: () => true });
    try {
      if (accountId) registry.ensureConversation("codex", path.join(directory, sessionId + ".jsonl"), accountId);
      const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
        sessionId, endpoint, ...(scenario === "native-exited"
          ? { status: "live" as const, turn: "busy" as const, activeTurnRef: "unfinished" }
          : { status: "idle" as const, turn: "terminal" as const, transcriptRecords: [
              { type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } },
            ] }),
      });
      if (!weakReference && !seat && (!incoming || incomingSettled)) registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "paused", role: "builder",
        slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
      const guarded = settleAtClaim || scenario === "guarded-pause" || scenario === "settled-send" || scenario === "missing-launch"
        || scenario === "interrupted-publication" || scenario === "guarded-queued";
      const discard = staleDelivery || scenario === "discarded-operation" || scenario === "discard-during-bind";
      const paused = scenario === "paused" || oldRetry || customJournal || queued || scenario === "discarded-operation" || guarded || (interrupted && !seat);
      const worktree = path.join(directory, "repo-pipeline-paused");
      if (paused || incomingSettled) {
        const pipeline = recipientDispatchPipeline(conversation.id, "paused");
        pipeline.state = runningStage || incomingSettled ? "running" : "paused";
        pipeline.runs[0]!.attempts[0]!.state = settleAtClaim || runningStage ? "running" : "passed";
        pipeline.cursor = { stageId: "build", state: runningStage ? "running" : "committing", input: null, activatedBy: null };
        const attempt = pipeline.runs[0]!.attempts[0]!;
        if (weakReference) {
          pipeline.state = scenario.startsWith("direct-drain-paused") || !drain ? "paused" : "running";
          attempt.conversationId = null;
          if (!scenario.includes("path")) attempt.sessionId = sessionId;
          else attempt.agentPath = artifactPath;
        }
        if (scenario === "direct-drain-repair" || scenario === "direct-drain-settled" || scenario === "direct-drain-paused-passed") attempt.state = "passed";
        if (parked) {
          pipeline.state = "needs_decision";
          attempt.state = scenario === "direct-parked-decision" ? "needs_decision" : "failed";
          attempt.launchId = randomUUID();
          attempt.agentPath = artifactPath;
          if (scenario === "direct-parked-answered") attempt.verdict = { status: "fail", findings: ["settled"] };
        }
        if (guarded) {
          expect(Bun.spawnSync(["git", "init", "--quiet", worktree], { cwd: directory }).exitCode).toBe(0);
          fs.writeFileSync(path.join(worktree, ".git", "delegatus-stage-owner"), "settled");
          pipeline.repoDir = path.join(directory, "repo");
          pipeline.worktreeDir = worktree;
          if (scenario !== "missing-launch") pipeline.runs[0]!.attempts[0]!.launchId = randomUUID();
        }
        savePipelines([pipeline]);
      }
      loadPipelines();
      const read = () => registry.readOnlySnapshot().entries[id]!;
      const entry = read();
      const owner = scenario === "dead-owner" || incomingMissing ? { ...identity, pid: 2_147_483_647, startIdentity: "2147483647:1" }
        : scenario === "unknown-owner" ? { ...identity, startIdentity: null }
          : scenario === "other-namespace" || scenario === "namespace-queued" ? { ...identity, pid: 2_147_483_647, startIdentity: "2147483647:1", bootEpoch: "different-namespace" }
          : scenario === "live-owner" ? identity : null;
      registry.upsert({ ...entry, cwd: guarded ? worktree : entry.cwd,
        claimOwner: owner ? "structured-host:" + JSON.stringify(owner) : null,
        structuredHost: { ...entry.structuredHost!, process: identity } });
      const readRows = () => new Map([[id, read()]]);
      const census = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, readRows(), () => "alive");
      expect(census.hosts[id]).toBe(3);
      const target = { container: "viewer-successor", image: "viewer:incoming", endpoint: "http://127.0.0.1:1", revision: "c".repeat(40),
        artifactEvidence: true, hotStateBackend: HOT_STATE_BACKEND } as const;
      const deployment = journal.admitViewerDeployment({
        idempotencyKey: "fixture", requestedRevision: target.revision, revision: target.revision,
      }, identity);
      if (deployment.state !== "accepted") throw new Error("fixture deployment refused");
      journal.updateViewerDeployment(deployment.deploymentId, {
        phase: scenario === "current" ? "promoting" : "post-promotion-health",
        candidate: scenario === "different-candidate" ? { ...target, container: "different" } : target,
      });
      process.env[HOT_STATE_RELEASE_REVISION_ENV] = target.revision;
      fs.writeFileSync(path.join(directory, "viewer-release.json"), JSON.stringify(target));
      const authority = markHotStateActivationReady(directory, publishHotStateAuthority(directory, "sqlite", target.revision, { epoch: 12 }));
      if (scenario === "already-ready") markViewerReleaseReady(directory, authority);
      const evidence = path.join(directory, "deployments", "artifact-evidence");
      fs.mkdirSync(evidence, { recursive: true });
      if (scenario !== "normal-boot") fs.writeFileSync(path.join(evidence, artifactKey(target.container) + ".handoff.json"),
        JSON.stringify({ revision: scenario === "other-release" ? "b".repeat(40) : target.revision,
          fenced: scenario !== "unfenced", fenceEpoch: authority.epoch - (scenario === "other-epoch" ? 3 : 1),
          census: scenario === "other-writer" ? { ...census, hosts: { [id]: 2 } } : census }));
      if (scenario === "missing-socket") fs.unlinkSync(socket);
      if (exited) {
        // The row still records the native identity captured by the old
        // Viewer. Only independently owed work can request a new process.
        registry.holdDelivery(conversation.id, "queued", "original", "text", [], null,
          { operationId: "original", kind: "send", policy: "queue", turnId: null });
        const current = read();
        registry.upsert({ ...current, structuredHost: { ...current.structuredHost!,
          process: { ...identity, pid: 2_147_483_647, startIdentity: "2147483647:1" } } });
        fs.unlinkSync(socket);
      }
      if (interrupted) {
        // A separate Viewer takes the SQLite writer and exits before it
        // publishes the connection. Only its durable evidence can survive.
        const prior = Bun.spawn([process.execPath, "-e", `
          import { AgentRegistry } from "./src/lib/agent/registry";
          import { captureProcessIdentity } from "./src/lib/processIdentity";
          import { managedListenerHandoff } from "./src/lib/runtime/managedListenerHandoff";
          import { markHotStateActivationReady, readHotStateAuthority } from "./src/lib/state/hotStateAuthority";
          const directory = ${JSON.stringify(directory)};
          markHotStateActivationReady(directory, readHotStateAuthority(directory));
          const registry = new AgentRegistry(${JSON.stringify(registry.filename)}, undefined, undefined, { sqliteMode: "sqlite" });
          const proof = managedListenerHandoff(directory, registry.readOnlySnapshot()).get(${JSON.stringify(id)});
          const key = ${JSON.stringify(key)};
          const claim = proof && registry.claimStructuredHost(key, captureProcessIdentity(process.pid), {
            allowUnhosted: true, reconnectCodex: proof, managedListener: proof,
          });
          if (!claim) throw new Error("fixture could not acquire the listener");
          if (${becameLive}) registry.upsert({ ...claim, status: "live",
            structuredHost: { ...claim.structuredHost, activeTurnRef: "native-work" } });
          if (${scenario === "completed-promotion"} && !registry.publishManagedListener(key, claim.claimOwner, claim.claimEpoch)) {
            throw new Error("fixture could not publish the listener");
          }
          registry.close();
        `], { stdout: "ignore", stderr: "pipe" });
        expect(await prior.exited, await new Response(prior.stderr).text()).toBe(0);
        if (scenario === "completed-promotion") {
          expect(read().pendingManagedListenerEpoch).toBeUndefined();
          expect(read().managedListenerClaim?.epoch).toBe(4);
          journal.updateViewerDeployment(deployment.deploymentId, { phase: "succeeded", terminal: true });
        } else expect(read().pendingManagedListenerEpoch).toBe(4);
        if (becameLive) expect(read().structuredHost?.activeTurnRef).toBe("native-work");
        markHotStateActivationReady(directory, readHotStateAuthority(directory)!);
        if (scenario === "replaced-socket" || scenario === "replaced-queued") {
          const other = path.join(directory, "other");
          fs.mkdirSync(other, { mode: 0o700 });
          const next = path.join(other, "rpc.sock");
          fs.renameSync(socket, next);
          const current = read();
          registry.upsert({ ...current, structuredHost: { ...current.structuredHost!, endpoint: "codex-unix:" + next } });
        }
      }
      const openNative = CodexAppServerHost.adopt.bind(CodexAppServerHost);
      let observeHead: CodexAppServerHostOptions["observeIdleQueue"];
      const transitions: string[] = [];
      const queueClient = runtimeJournalClient(journal);
      queueClient.nativeQueueRead = async id => journal.nativeQueueRead(id);
      queueClient.nativeQueueTransition = async (operationId, transition) => {
        transitions.push(transition.phase);
        const result = journal.nativeQueueTransition(operationId, transition);
        if (changingHead && transition.phase === "observed-queued") {
          const mutation = journal.executeOperation({ kind: "native-queue", operationId: "mutation", idempotencyKey: "mutation",
            action: scenario === "accepted-delete-race" ? "delete" : "update", conversationId: conversation.id,
            binding: { threadId: sessionId, accountId }, entryId: "original", expectedRevision: 1,
            ...(scenario === "accepted-update-race" ? { text: "updated" } : {}) });
          expect(mutation.receipt.status, mutation.receipt.reason ?? "new mutation").not.toBe("rejected");
          expect(journal.nativeQueueRead(conversation.id)[0]).toMatchObject({ mutationOperationId: "mutation" });
        }
        return result;
      };
      const exerciseQueue = async (preserveIdleQueue?: boolean, canRecoverIdleQueue?: () => boolean) => {
        const active = (seat && !revoked && !rotation && !changingHead) || incomingMissing || scenario === "incoming-seat" || scenario === "incoming-earlier"
          || scenario === "running-during-bind" || scenario === "link-during-bind"
          || (direct && runningStage && !changingHead && !switchHold && !passiveAttempt && !cutoff && scenario !== "direct-other-head" && scenario !== "accepted-mismatch");
        const native = new FakeAppServer(sessionId, sessionId, false, [], { type: "idle" });
        if (changingHead) {
          // The lightweight host used for the registration assertion has
          // no native queue. Restore the real capability before admission.
          journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
            conversationId: conversation.id, sessionKey: key, hostKind: "codex-app-server", host: "hosted",
            turn: "idle", accountId, capabilities: { steer: true, nativeQueue: true, structuredAttention: true },
          } });
        }
        native.userAgent = "codex_desktop_app/0.159.0 (Linux)";
        native.paginatedHistory = true;
        native.nativeQueueItems = [{ id: "waiting", clientUserMessageId: "original", input: [{ type: "text", text: "queued" }] }];
        if (switchHold) registry.holdForFailedSwitch(conversation.id, { operationId: "switch", accountId: "other", reason: "failed" });
        if (accountId) {
          expect(registry.conversation(conversation.id)?.generations.at(-1)?.accountId).toBe(accountId);
          expect(canRecoverIdleQueue?.()).toBeTrue();
          registry.recordQuotaObservation({ engine: "codex", accountId, authenticated: true,
            authCheckedAt: new Date().toISOString(), observedAt: new Date().toISOString(), bootId: "fixture",
            provenance: { source: "live", reason: null, staleSince: null }, limits: { session: null,
              weekly: { usedPercent: 99, resetsAt: Math.floor(Date.now() / 1000) + 86400 }, plan: "pro",
              capturedAt: Date.now() / 1000, credits: { hasCredits: true, balance: "10", unlimited: false } } });
        }
        const standing = rotation ? spyOn(seats, "orchestratorSeatWriteStanding").mockReturnValue({
          kind: "revoked", project: "current", successorConversationId: "conversation_successor",
        }) : null;
        const connection = await openNative(sessionId, {
          cwd: directory, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(native),
          readProtocolVersion: () => "0.162.1", preserveIdleQueue, canRecoverIdleQueue, observeIdleQueue: observeHead,
        }).finally(() => standing?.mockRestore());
        try {
          const starts = native.requests.filter(request => request.method === "thread/queue/start");
          expect(native.requests.some(request => request.method === "thread/queue/add")).toBeFalse();
          expect(starts.map(request => request.params)).toEqual(active ? [{ threadId: sessionId, queuedSubmissionId: "waiting" }] : []);
          expect(native.nativeQueueItems.map(item => item.id)).toEqual(active ? [] : ["waiting"]);
          if (accepted) expect(transitions).toEqual(active || changingHead ? ["observed-queued"] : []);
          if (changingHead) expect(journal.nativeQueueRead(conversation.id)[0]).toMatchObject({ mutationOperationId: "mutation" });
          if (rotation) expect(journal.nativeQueueRead(conversation.id)[0]).toMatchObject({ state: "queued", nativeSubmissionId: "waiting" });
          if (switchHold) {
            expect(registry.switchHold(conversation.id)?.operationId).toBe("switch");
            expect(journal.nativeQueueRead(conversation.id)[0]?.state).toBe("queued");
            expect(canRecoverIdleQueue?.()).toBeFalse();
            registry.releaseSwitchHold(conversation.id);
            expect(canRecoverIdleQueue?.()).toBeTrue();
          }
        } finally { await connection.release(); }
      };
      const discardOperation = () => journal.transitionOperation("discard", "failed",
        { reason: RUNTIME_DELIVERY_DISCARDED_REASON }, { fromStatuses: ["queued"] });
      if (queued || earlier || incomingMissing || rotation) {
        journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
          conversationId: conversation.id, sessionKey: key, hostKind: "codex-app-server", host: "hosted",
          turn: "idle", accountId, capabilities: { steer: true, nativeQueue: true, structuredAttention: true },
        } });
        if (direct) journal.executeOperation({ kind: "native-queue", action: "add", operationId: "original", idempotencyKey: "original",
          conversationId: conversation.id, text: "queued", binding: { threadId: sessionId, accountId } });
        else journal.executeOperation({ kind: "send", operationId: "original", idempotencyKey: "original",
          conversationId: conversation.id, text: "queued", policy: "queue", turnId: null });
        journal.nativeQueueTransition("original", { phase: "prepared", input: [
          { type: "text", text: scenario === "accepted-mismatch" ? "different" : "queued" },
        ] });
        if (scenario === "accepted-uncertain") journal.nativeQueueTransition("original", { phase: "uncertain", reason: "lost response" });
        if (!accepted) journal.nativeQueueTransition("original", { phase: "acknowledged",
          nativeSubmissionId: scenario.endsWith("other-head") ? "different" : "waiting" });
        if (!accepted) expect(journal.operationResult("original")?.receipt.status).toBe(direct ? "applied" : "queued");
        if (scenario === "direct-only") {
          for (const binding of [{ threadId: sessionId, accountId: "another-account" }, { threadId: randomUUID(), accountId: null }]) {
            expect(hasOpenStartupOperation(directory, [conversation.id], binding, undefined, "waiting"))
              .toEqual({ state: "ok", value: false });
          }
        }
        if (direct && !accepted && !earlier && scenario !== "direct-only") {
          expect(journal.executeOperation({ kind: "send", operationId: "later", idempotencyKey: "later",
            conversationId: conversation.id, text: "followup", policy: "queue", turnId: null }).receipt.status).toBe("queued");
          journal.nativeQueueTransition("later", { phase: "prepared", input: [{ type: "text", text: "followup" }] });
          journal.nativeQueueTransition("later", { phase: "acknowledged", nativeSubmissionId: "second" });
        }
      }
      const afterRegistration: string[] = [];
      const deletions: unknown[] = [];
      const additionId = "stage-publication-repair-paused-build-1";
      if (drain) {
        const input = [{ type: "text" as const, text: "repair the rejected publication" }];
        const health = host.health.bind(host);
        host.health = async () => ({ ...await health(), activeFlags: ["native-queue"] });
        Object.assign(host, { nativeQueue: {
          queue: new NativeCodexQueue({ rpc: async (method, params) => {
            if (method === "thread/queue/list") return { data: [], nextCursor: null };
            if (method === "thread/queue/delete") {
              deletions.push(params.queuedSubmissionId);
              return { deleted: true };
            }
            if (method === "thread/queue/add") {
              afterRegistration.push(String(params.clientUserMessageId));
              return { queuedSubmission: { id: "repair", clientUserMessageId: params.clientUserMessageId, input } };
            }
            afterRegistration.push(String(params.queuedSubmissionId));
            return { turn: { id: "resumed", status: "inProgress", items: [] } };
          } }, sessionId),
          prepare: async () => input, evidence: async () => null,
        } });
        const start = add ? journal.executeOperation({ kind: "native-queue", action: "add", operationId: additionId,
          idempotencyKey: additionId, conversationId: conversation.id, binding: { threadId: sessionId, accountId }, text: input[0]!.text })
          : journal.executeOperation({ kind: "native-queue", action: "start", operationId: "resume-head",
          idempotencyKey: "resume-head", conversationId: conversation.id, binding: { threadId: sessionId, accountId },
          entryId: "original", expectedRevision: 1, turnId: null });
        expect(start.receipt.status).not.toBe("rejected");
      }
      if (discard || incomingDiscard) {
        projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
        expect(journal.executeOperation({ kind: "send", operationId: "discard", idempotencyKey: "discard",
          conversationId: conversation.id, text: "cancelled", policy: "queue", turnId: null }).receipt.status).toBe("queued");
      }
      if (staleDelivery) {
        const pending = registry.holdDelivery(conversation.id, "cancelled", "discard", "text", [], null,
          { operationId: "discard", kind: "send", policy: "queue", turnId: null });
        expect(pending.state).toBe("assigned");
        discardOperation();
      }
      if (incoming) {
        const client = queueClient;
        loadPipelines();
        await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
          watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
        const { recoverDeadStructuredConversation, StructuredOrphanGraceError } = await import("./structuredRecovery");
        const memory = spyOn(procBackend, "systemMemory").mockReturnValue({
          ramTotal: 8 * 1024 ** 3, ramAvailable: 4 * 1024 ** 3, swapTotal: 0, swapUsed: 0,
        });
        const completed = () => candidateHandoffAdopted(census.hosts, readRows(), () => true).completed;
        const beforePublication: number[] = [];
        const currentSeats = spyOn(seats, "activeOrchestratorSeats").mockReturnValue(scenario === "incoming-seat"
          ? [activeSeat("current", 1, conversation.id, artifactPath)] : []);
        let recoverQueue: (() => boolean) | undefined;
        let preserveQueue: boolean | undefined;
        const adopt = spyOn(CodexAppServerHost, "adopt").mockImplementation(async (_thread, options) => {
          beforePublication.push(completed());
          observeHead = options.observeIdleQueue;
          if (incomingMissing) recoverQueue = options.canRecoverIdleQueue;
          if (incomingSettled) {
            recoverQueue = options.canRecoverIdleQueue;
            expect(recoverQueue?.()).toBeFalse();
          }
          if (incomingDiscard) {
            recoverQueue = options.canRecoverIdleQueue;
            preserveQueue = options.preserveIdleQueue;
            expect(recoverQueue?.()).toBe(!passiveAttempt);
            discardOperation();
          }
          return host as never;
        });
        const publish = spyOn(registry, "publishManagedListener");
        const signals: number[] = [];
        if (scenario === "incoming-retry") publish.mockReturnValueOnce(false);
        const recover = () => recoverDeadStructuredConversation({
          path: artifactPath, conversationId: conversation.id, reconnectLiveHost: true,
          operationId: incomingDiscard ? "discard" : incomingMissing ? "original" : undefined,
        }, {
          registry, client, transportAvailable: () => true, park: () => null,
          orphanStop: { signal: pid => { signals.push(pid); throw new Error("unexpected signal"); }, deadlineMs: 50 },
          resolveAccount: () => ({ engine: "codex", accountId: "default", kind: "legacy", home: directory, transcriptRoot: directory, env: { NODE_ENV: "test" } }),
          spawn: async () => { throw new Error("unexpected new process"); },
        });
        try {
          if (incomingMissing) {
            fs.renameSync(socket, socket + ".held");
            await expect(recover()).rejects.toBeInstanceOf(StructuredOrphanGraceError);
            expect(signals).toEqual([]);
            expect(read().structuredHost?.process).toEqual(identity);
            expect(read().claimEpoch).toBe(3);
            expect(completed()).toBe(0);
            expect(journal.operationResult("original")?.receipt.status).toBe("queued");
            expect(journal.nativeQueueRead(conversation.id).map(item => item.nativeSubmissionId)).toEqual(["waiting"]);
            fs.renameSync(socket + ".held", socket);
          }
          if (scenario === "incoming-retry") {
            await expect(recover()).rejects.toThrow("superseded");
            expect(completed()).toBe(0);
            expect(hasStructuredDeliveryHost(key)).toBeFalse();
            expect(read().claimOwner).toBeNull();
          }
          expect((await recover())?.reconnected).toBeTrue();
          expect(beforePublication).toEqual(scenario === "incoming-retry" ? [0, 0] : [0]);
          expect(completed()).toBe(1);
          expect(read().pendingManagedListenerEpoch).toBeUndefined();
          expect(hasStructuredDeliveryHost(key)).toBeTrue();
          expect(releases).toBe(0);
          if (incomingSettled || incomingMissing) await exerciseQueue(false, recoverQueue);
          if (incomingDiscard) {
            await exerciseQueue(preserveQueue, recoverQueue);
            expect(journal.operationResult("discard")?.receipt).toMatchObject({ status: "failed", reason: RUNTIME_DELIVERY_DISCARDED_REASON });
          }
        } finally {
          publish.mockRestore();
          adopt.mockRestore();
          memory.mockRestore();
          currentSeats.mockRestore();
        }
        return;
      }
      const claimListener = () => {
        const proof = managedListenerHandoff(directory, registry.readOnlySnapshot()).get(id)!;
        const other = registry.claimStructuredHost(key, identity, {
          allowUnhosted: true, reconnectCodex: proof, managedListener: proof,
        })!;
        expect(other.pendingManagedListenerEpoch).toBe(4);
        return () => expect(registry.releaseStructuredHostClaim(key, other.claimOwner!, other.claimEpoch)).toBeTrue();
      };
      let release = overlap ? claimListener() : undefined;
      const timers: { run: () => void | Promise<void>; delay: number }[] = [];
      if (oldRetry) {
        const retries = startupRowRetries(registry);
        for (let attempt = 0; attempt < 6; attempt++) {
          await retries.failed(id, "incumbent-owned", Date.now(), () => {}, scenario.includes("resolved"));
        }
        expect(retries.get(id)?.quarantined).toBeTrue();
        expect(retries.due(id)).toBeFalse();
      }
      let claims = 0;
      const observed: { completed: number; preserveQueue?: boolean; samePid: boolean }[] = [];
      const deferred = scenario === "second-pass" || scenario === "late-pass" ? addStructuredRestartConversation(registry, directory,
        { sessionId: randomUUID(), status: "idle", turn: "terminal" }).conversation.id : undefined;
      let defer = true;
      let interrupt = interruptPublication;
      let settle = settleAtClaim;
      const send = scenario === "settled-send" ? registry.holdDelivery(conversation.id, "in flight", "settled-at-claim") : null;
      let canRecoverIdleQueue: (() => boolean) | undefined;
      let queueRefusal: unknown;
      let seatActive = seat;
      let retired = false;
      let dispatchAllowed: boolean | undefined;
      let socketReused: boolean | undefined;
      if (scenario === "socket-returns" || socketRetry) fs.renameSync(socket, socket + ".held");
      const start = () => adoptStructuredHostsAtStartup({
        registry, client: queueClient, resolveCodexOwner: () => null,
        orchestratorSeats: () => seatActive ? [activeSeat("current", 1, conversation.id, artifactPath)] : [],
        assertActive: () => { if (retired) throw new Error("release retired"); },
        pipelineEvidence: paused ? undefined : () => ({
          settled: new Set<string>(), deferred: new Set<string>(scenario === "deferred" ? [conversation.id] : deferred && defer ? [deferred] : []),
        }),
        schedule: (run, delay) => { timers.push({ run, delay }); return { unref() {} }; },
        adopt: async (received, optionsFor, env, shouldAdopt = () => true, progress, hooks) => {
          if (scenario === "socket-returns") fs.renameSync(socket + ".held", socket);
          if (release && scenario === "overlapping-claim") { release(); release = undefined; }
          if (!shouldAdopt(read())) return [];
          if (settle) {
            settle = false;
            const pipeline = loadPipelines()[0]!;
            pipeline.runs[0]!.attempts[0]!.state = "passed";
            savePipelines([pipeline]);
          }
          // An addressed reconnect takes and releases the writer after selection.
          if (intervening) {
            const releaseInterveningClaim = claimListener();
            releaseInterveningClaim();
          }
          if (send) registry.recordDeliveryOutcome(send.id, "delivered");
          if (scenario === "discarded-operation") discardOperation();
          if (scenario === "lost-socket") {
            fs.unlinkSync(socket);
            expect(await hooks!.claimHost!(read(), identity)).toBeNull();
            return [];
          }
          return adoptCodexRegistryHosts(received, exited ? () => ({ cwd: directory }) : optionsFor, env, shouldAdopt, progress, {
            ...hooks, admit: () => null,
            adoptHost: async (_thread, options) => {
              claims++;
              socketReused = !!options.socketOwner;
              const { completed } = candidateHandoffAdopted(census.hosts, readRows(), () => true);
              observed.push({ completed, preserveQueue: options.preserveIdleQueue, samePid: options.socketOwner?.process.pid === identity.pid });
              canRecoverIdleQueue = options.canRecoverIdleQueue;
              observeHead = options.observeIdleQueue;
              if (rotation) seatActive = false;
              if (revoked) {
                expect(canRecoverIdleQueue?.()).toBeTrue();
                if (scenario === "seat-revoked") seatActive = false;
                if (scenario === "release-revoked") retired = true;
                const writer = scenario === "writer-revoked" ? spyOn(registry, "ownsStructuredHostClaim").mockReturnValue(false) : null;
                try { dispatchAllowed = canRecoverIdleQueue?.(); }
                catch (error) { queueRefusal = error; }
                finally { writer?.mockRestore(); retired = false; }
              }
              if (pipelineChanged && claims === 1) {
                expect(canRecoverIdleQueue?.()).toBeTrue();
                const pipeline = loadPipelines()[0]!;
                if (scenario === "settled-during-bind") {
                  pipeline.runs[0]!.attempts[0]!.state = "passed";
                  pipeline.cursor!.state = "committing";
                } else {
                  pipeline.workLinks = [{ repository: "acme/widgets", number: 10, kind: "pr",
                    addedAt: "2026-10-01T00:00:00.000Z", addedBy: "operator" }];
                }
                savePipelines([pipeline]);
                try { canRecoverIdleQueue?.(); }
                catch (error) { queueRefusal = error; throw error; }
              }
              if (scenario === "discard-during-bind") {
                expect(canRecoverIdleQueue?.()).toBeTrue();
                discardOperation();
                expect(canRecoverIdleQueue?.()).toBeFalse();
              }
              if (retry && (claims === 1 || scenario === "retry-failed")) throw new Error("initial connection closed");
              return host as never;
            },
          });
        },
        adoptClaude: async () => {
          if (interrupt) {
            interrupt = false;
            throw new Error("interrupted after Codex bind");
          }
          return [];
        },
      });
      if (interruptPublication) {
        await expect(start()).rejects.toThrow("interrupted after Codex bind");
        expect(read().pendingManagedListenerEpoch).toBe(4);
        expect(candidateHandoffAdopted(census.hosts, readRows(), () => true)).toEqual({ completed: 0, total: 1 });
        if (scenario === "active-seat-retry") {
          const current = read();
          registry.upsert({ ...current, status: "live", structuredHost: { ...current.structuredHost!, activeTurnRef: "started" } });
          expect(read().status).toBe("live");
        }
      }
      if (scenario === "ledger-retry") {
        const previous = process.env.LLV_RUNTIME_JOURNAL;
        process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "missing-journal.sqlite");
        try {
          const failure = await start().then(() => null, error => error);
          expect(failure).not.toBeNull();
          expect(classifyStructuredHostStartupError(failure)).toMatchObject({
            disposition: "recoverable", category: "runtime-host-unavailable",
          });
          expect(read().claimEpoch).toBe(3);
          expect(claims).toBe(0);
        } finally {
          if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
          else process.env.LLV_RUNTIME_JOURNAL = previous;
        }
      }
      const reader = pipelineState.readRecipientPipelineEvidence;
      let blockedReads = 0;
      const faultyRead = scenario === "direct-drain-unreadable" ? spyOn(pipelineState, "readRecipientPipelineEvidence")
        .mockImplementation((...args) => {
          if (hasStructuredDeliveryHost(key) && read().pendingManagedListenerEpoch === undefined) {
            blockedReads++;
            throw new Error("pipeline ownership temporarily unavailable");
          }
          return reader(...args);
        }) : null;
      const adopted = await start().finally(() => faultyRead?.mockRestore());
      if (drain) {
        expect(read().claimEpoch).toBe(4);
        expect(hasStructuredDeliveryHost(key)).toBeTrue();
        expect(read().pendingManagedListenerEpoch).toBeUndefined();
        if (add) {
          if (faultyRead) {
            expect(blockedReads).toBeGreaterThan(0);
            expect(afterRegistration).toEqual([]);
            expect(journal.operationResult(additionId)?.receipt.status).not.toBe("failed");
            await kickStructuredDeliveryQueue();
          }
          expect(afterRegistration).toEqual([additionId]);
          expect(journal.operationResult(additionId)?.receipt.status).toBe("applied");
          return;
        }
        const active = scenario === "direct-drain-active";
        expect(afterRegistration).toEqual(active ? ["waiting"] : []);
        if (!active) {
          expect(journal.nativeQueueRead(conversation.id)[0]).toMatchObject({ state: "queued", nativeSubmissionId: "waiting" });
          if (scenario !== "direct-drain-settled") expect(loadPipelines()[0]?.state).toBe("paused");
          expect(journal.operationResult("resume-head")?.receipt.status).toBe("failed");
          expect(journal.nativeQueueRead(conversation.id)[0]?.mutationOperationId).toBeNull();
          const settled = transitions.slice();
          await kickStructuredDeliveryQueue();
          expect(transitions).toEqual(settled);
          const deletion = journal.executeOperation({ kind: "native-queue", action: "delete", operationId: "remove-head",
            idempotencyKey: "remove-head", conversationId: conversation.id, binding: { threadId: sessionId, accountId },
            entryId: "original", expectedRevision: 1 });
          expect(deletion.receipt.status).not.toBe("rejected");
          await kickStructuredDeliveryQueue();
          expect(deletions).toEqual(["waiting"]);
          expect(afterRegistration).toEqual([]);
          expect(journal.nativeQueueRead(conversation.id).find(row => row.entryId === "original")?.state).toBe("removed");
        }
        return;
      }
      if (rejected) {
        expect(claims).toBe(0);
        expect(hasStructuredDeliveryHost(key)).toBeFalse();
        expect(journal.nativeQueueRead(conversation.id)[0]?.state).toBe("queued");
        expect(read().claimEpoch).toBe(interrupted ? 4 : 3);
        expect(candidateHandoffAdopted(census.hosts, readRows(), claim =>
          claim === "structured-host:" + JSON.stringify(identity))).toEqual({ completed: 0, total: 1 });
        return;
      }
      if (exited) {
        expect(claims).toBe(Number(runningStage));
        expect(socketReused).toBe(runningStage ? false : undefined);
        expect(journal.operationResult("original")?.receipt.status).toBe("queued");
        expect(hasStructuredDeliveryHost(key)).toBe(runningStage);
        return;
      }
      if (revoked) {
        expect(claims).toBe(1);
        if (scenario === "seat-revoked") {
          expect(dispatchAllowed).toBeFalse();
          await exerciseQueue(false, canRecoverIdleQueue);
        } else {
          expect(dispatchAllowed).toBeUndefined();
          expect(queueRefusal).toBeInstanceOf(Error);
        }
        return;
      }
      if (pipelineChanged) {
        expect(String(queueRefusal)).toContain("pipeline authority changed");
        expect(claims).toBe(1);
        expect(read().claimOwner).toBeNull();
        expect(read().claimEpoch).toBe(4);
        expect(hasStructuredDeliveryHost(key)).toBeFalse();
        expect(journal.nativeQueueRead(conversation.id).map(item => item.nativeSubmissionId)).toEqual(["waiting"]);
        const timer = timers.shift()!;
        expect(timer).toBeDefined();
        const due = spyOn(startupRowRetries(registry), "due").mockReturnValue(true);
        try { await timer.run(); } finally { due.mockRestore(); }
        expect(read().claimEpoch).toBe(5);
        expect(claims).toBe(2);
      }
      if (socketRetry) {
        expect(claims).toBe(0);
        expect(read().claimEpoch).toBe(3);
        expect(read().structuredHost?.process).toEqual(identity);
        expect(candidateHandoffAdopted(census.hosts, readRows(), () => true)).toEqual({ completed: 0, total: 1 });
        fs.renameSync(socket + ".held", socket);
        const timer = timers.shift()!;
        expect(timer).toBeDefined();
        const due = spyOn(startupRowRetries(registry), "due").mockReturnValue(true);
        try { await timer.run(); } finally { due.mockRestore(); }
        expect(claims).toBe(1);
      }
      if (settleAtClaim) {
        expect(claims).toBe(0);
        expect(read().claimEpoch).toBe(3);
        const timer = timers.shift()!;
        expect(timer).toBeDefined();
        await timer.run();
        expect(claims).toBe(1);
        expect(read().claimEpoch).toBe(4);
      }
      if (scenario === "overlapping-release") {
        expect(claims).toBe(0);
        expect(read().pendingManagedListenerEpoch).toBe(4);
        release!();
        release = undefined;
        const timer = timers.shift()!;
        expect(timer).toBeDefined();
        const due = spyOn(startupRowRetries(registry), "due").mockReturnValue(true);
        try { await timer.run(); } finally { due.mockRestore(); }
      }
      if (interruptPublication) {
        expect(releases).toBe(0);
        expect(claims).toBe(1);
        expect(read().claimEpoch).toBe(4);
        expect(read().pendingManagedListenerEpoch).toBeUndefined();
      }
      if (retry || deferred) {
        if (scenario === "late-pass") journal.updateViewerDeployment(deployment.deploymentId, { phase: "succeeded", terminal: true });
        defer = false;
        const timer = timers.shift()!;
        expect(timer).toBeDefined();
        if (retry) {
          expect(read().claimEpoch).toBe(4);
          if (oldRetry) {
            expect(startupRowRetries(registry).get(id)?.resolved).not.toBeTrue();
            expect(timer.delay).toBeLessThan(30_000);
          }
          const due = spyOn(startupRowRetries(registry), "due").mockReturnValue(true);
          try { await timer.run(); } finally { due.mockRestore(); }
          expect(claims).toBe(2);
          expect(read().claimEpoch).toBe(5);
        } else {
          await timer.run();
          expect(claims).toBe(1);
          expect(read().claimEpoch).toBe(4);
        }
      }
      if (oldRetry) expect(startupRowRetries(registry).get(id)).toBeUndefined();
      const expected = rotation || oldRetry || becameLive || settleAtClaim || customJournal || overlap || intervening || interruptPublication || discard || queued || ["current", "already-ready", "paused", "guarded-pause",
        "settled-send", "dead-owner", "retry", "second-pass", "interrupted-claim", "ledger-retry", "late-pass", "active-seat"].includes(scenario);
      if (scenario === "interrupted-claim" || scenario.startsWith("claim-") || becameLive || intervening || overlap) expect(read().claimEpoch).toBe(5);
      expect(candidateHandoffAdopted(census.hosts, readRows(), (owner, native) =>
        owner === "structured-host:" + JSON.stringify(identity) && native.pid === identity.pid)).toEqual({ completed: Number(expected), total: 1 });
      expect(observed).toEqual(Array.from({ length: retry || pipelineChanged ? 2 : Number(expected) },
        (_, index) => ({ completed: 0, preserveQueue: (index === 1 && scenario === "settled-during-bind")
          || passiveAttempt || (!seat && !runningStage && scenario !== "discard-during-bind"), samePid: true })));
      if (queued && !accepted) {
        expect(journal.operationResult("original")?.receipt.status).toBe(direct ? "applied" : "queued");
        expect(journal.nativeQueueRead(conversation.id).find(item => item.entryId === "original")).toMatchObject({
          state: "queued", nativeSubmissionId: scenario === "direct-other-head" ? "different" : "waiting",
        });
      }
      if (seat || oldRetry || settleAtClaim || scenario === "guarded-pause" || discard || queued || intervening || overlap) {
        await exerciseQueue(observed.at(-1)!.preserveQueue, canRecoverIdleQueue);
      }
      if (!retry) expect(adopted.filter(item => item.key.sessionId === sessionId)).toHaveLength(Number(expected && !settleAtClaim && !socketRetry && !pipelineChanged && scenario !== "overlapping-release"));
      expect(hasStructuredDeliveryHost(key)).toBe(expected);
      expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
      expect(ledger.writes).toEqual([]);
      if (staleDelivery) expect(journal.operationResult("discard")?.receipt.status).toBe("failed");
      else expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
      if (guarded) expect(fs.readFileSync(path.join(worktree, ".git", "delegatus-stage-owner"), "utf8")).toBe("settled");
      if (paused && !runningStage) expect(loadPipelines()[0]).toMatchObject({
        state: "paused", cursor: { stageId: "build", state: "committing" }, runs: [{ attempts: [{ state: "passed" }] }],
      });
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      await new Promise<void>(resolve => server.close(() => resolve()));
      journal.close();
      registry.close();
      if (previousRevision === undefined) delete process.env[HOT_STATE_RELEASE_REVISION_ENV];
      else process.env[HOT_STATE_RELEASE_REVISION_ENV] = previousRevision;
      if (previousJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
      else process.env.LLV_RUNTIME_JOURNAL = previousJournal;
      if (previousState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousState;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000,
);
