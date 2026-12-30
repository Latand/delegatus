import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { loadPipelines, savePipelines } from "@/lib/pipelines/store";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { HOT_STATE_BACKEND, HOT_STATE_RELEASE_REVISION_ENV, markHotStateActivationReady, markViewerReleaseReady, publishHotStateAuthority } from "@/lib/state/hotStateAuthority";
import { candidateHandoffAdopted, candidateHandoffAtFence } from "@/runtime-host/candidateLiveHandoff";
import { artifactKey } from "@/runtime-host/deploymentArtifacts";
import { RuntimeJournal } from "@/runtime-host/journal";
import { createFakeDeliveryLedger, FakeEngineHost } from "./fixtures/fakeEngineHost";
import { adoptStructuredHostsAtStartup } from "./startup";
import { addStructuredRestartConversation, recipientDispatchPipeline, runtimeJournalClient } from "./startupRecipient.fixture";
import { bindStructuredDeliveryQueue, hasStructuredDeliveryHost } from "./structuredDeliveryController";

test.skipIf(process.platform === "win32").each([
  "current", "already-ready", "paused", "other-epoch", "other-writer", "other-release", "unfenced",
  "deferred", "missing-socket", "lost-socket", "normal-boot",
] as const)(
  "managed update reconnects an idle pipeline socket without resuming the turn (%s)", async scenario => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "listener-"));
    const socket = path.join(directory, "rpc.sock");
    const server = net.createServer(client => { client.on("error", () => {}); client.end(); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    fs.chmodSync(socket, 0o600);
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const sessionId = randomUUID();
    const key = { engine: "codex" as const, sessionId };
    const id = `codex:${sessionId}`;
    const identity = captureProcessIdentity(process.pid);
    const endpoint = `codex-unix:${socket}`;
    const ledger = createFakeDeliveryLedger();
    const previousRevision = process.env[HOT_STATE_RELEASE_REVISION_ENV];
    const previousState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = directory;
    const host = Object.assign(new FakeEngineHost(ledger, {
      status: "idle", sessionKey: sessionId, endpoint, pid: process.pid,
      processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fake-v1",
      activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
    }), { onStateChange: () => () => {}, release: async () => {} });
    try {
      const { conversation } = addStructuredRestartConversation(registry, directory, {
        sessionId, status: "idle", turn: "terminal", endpoint,
        transcriptRecords: [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }],
      });
      registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "paused", role: "builder",
        slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
      if (scenario === "paused") {
        const pipeline = recipientDispatchPipeline(conversation.id, "paused");
        pipeline.state = "paused";
        pipeline.runs[0]!.attempts[0]!.state = "passed";
        pipeline.cursor = { stageId: "build", state: "committing", input: null, activatedBy: null };
        savePipelines([pipeline]);
      }
      const read = () => registry.readOnlySnapshot().entries[id]!;
      const entry = read();
      registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: identity } });
      const readRows = () => new Map([[id, read()]]);
      const census = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, readRows(), () => "alive");
      expect(census.hosts[id]).toBe(3);
      const target = { container: "viewer-successor", endpoint: "http://127.0.0.1:1", revision: "c".repeat(40),
        artifactEvidence: true, hotStateBackend: HOT_STATE_BACKEND };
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
      const adopted = await adoptStructuredHostsAtStartup({
        registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
        pipelineEvidence: scenario === "paused" ? undefined : () => ({
          settled: new Set<string>(), deferred: new Set<string>(scenario === "deferred" ? [conversation.id] : []),
        }),
        schedule: () => ({ unref() {} }),
        adopt: async (_received, _options, _env, shouldAdopt = () => true, _progress, hooks) => {
          if (!shouldAdopt(read())) return [];
          if (scenario === "lost-socket") {
            fs.unlinkSync(socket);
            expect(await hooks!.claimHost!(read(), identity)).toBeNull();
            return [];
          }
          const claimed = await hooks!.claimHost!(read(), identity);
          expect(claimed?.structuredHost?.process).toEqual(identity);
          expect(shouldAdopt(claimed!)).toBe(true);
          const item = { key, host: host as never };
          hooks!.onAdopted!(item);
          return [item];
        },
        adoptClaude: async () => [],
      });
      const expected = scenario === "current" || scenario === "already-ready" || scenario === "paused";
      expect(candidateHandoffAdopted(census.hosts, readRows(), (owner, native) =>
        owner === "structured-host:" + JSON.stringify(identity) && native.pid === identity.pid)).toEqual({ completed: Number(expected), total: 1 });
      expect(adopted.filter(item => item.key.sessionId === sessionId)).toHaveLength(Number(expected));
      expect(hasStructuredDeliveryHost(key)).toBe(expected);
      expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
      expect(ledger.writes).toEqual([]);
      expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
      if (scenario === "paused") expect(loadPipelines()[0]).toMatchObject({
        state: "paused", cursor: { stageId: "build", state: "committing" }, runs: [{ attempts: [{ state: "passed" }] }],
      });
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      await new Promise<void>(resolve => server.close(() => resolve()));
      journal.close();
      registry.close();
      if (previousRevision === undefined) delete process.env[HOT_STATE_RELEASE_REVISION_ENV];
      else process.env[HOT_STATE_RELEASE_REVISION_ENV] = previousRevision;
      if (previousState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousState;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000,
);
