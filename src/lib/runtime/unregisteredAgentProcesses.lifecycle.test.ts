import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, type SpawnReceipt } from "@/lib/agent/registry";
import { FIXTURE_CONVERSATION, FIXTURE_NOW, FIXTURE_SESSION, fixtureRecords, fixtureRegistry, at } from "@/lib/agentState/testFixture";
import { observeAgentProcess } from "@/lib/agentState/process";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { fixtureReport, stopFixtureIdentity, stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { RuntimeOperationCommand } from "./contracts";
import { readIdleJournalSession } from "./deploymentLedger";
import { readHostExit } from "./hostExit";
import { spawnNativeWaitOwner } from "./nativeWaitOwner";
import { treeHasOnlyMcpChildren } from "./structuredHostRetirement";
import { agentScopeEngine, reconcileUnregisteredAgentProcesses } from "./unregisteredAgentProcesses";

const launchId = "fixture-orphan-launch";
const now = FIXTURE_NOW + 2 * 3_600_000;
const idleMs = 3_600_000;

test("orphan custody recognizes native scopes in both agent slices", () => {
  const prefix = "0::/user.slice/delegatus-agents.slice";
  const stamp = "a".repeat(12);
  expect(agentScopeEngine(`${prefix}/delegatus-agent-claude-${stamp}.scope`)).toBe("claude");
  expect(agentScopeEngine(`${prefix}/delegatus-agents-work.slice/delegatus-agent-codex-${stamp}.scope`)).toBe("codex");
  expect(agentScopeEngine(`0::/user.slice/independent.slice/delegatus-agent-codex-${stamp}.scope`)).toBeNull();
});

for (const engine of ["claude", "codex"] as const) {
  test.skipIf(process.platform !== "linux").each([
    "dead-row", "dead-session", "absent-row", "live-row", "other-live-row", "ambiguous-owner", "open-journal", "probe-limit",
    "other-runtime-work", "replacement-owner", "resumed-turn", "release-changed", "writer-admission",
    "send-wins-runtime-admission", "pending-direct-delivery-origin", "pending-direct-delivery-runtime",
    "owner-census-32", "owner-census-512", "missing-launch-proof", "drain-fails-kill-before-signal",
    "ignores-sigterm", "survives-sigkill", "late-before-term", "late-before-escalation",
  ] as const)(`${engine} unregistered process reconciliation: %s`, async condition => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-orphan-"));
    const ignoresSigterm = condition === "ignores-sigterm" || condition === "survives-sigkill" || condition === "late-before-escalation";
    const binary = path.join(root, engine);
    // Use a versioned native image behind the CLI symlink in the absent-row
    // case. Linux reports the executable's target name through /proc.
    const executable = condition === "absent-row" ? path.join(root, "2.1.0") : binary;
    fs.copyFileSync(Bun.which("sleep")!, executable);
    fs.chmodSync(executable, 0o700);
    if (executable !== binary) fs.symlinkSync(executable, binary);
    const capability = createHash("sha256").update("fixture native launch").digest("base64url");
    const env = { ...process.env, ["LLV_SPAWN_" + "CAPABILITY"]: capability };
    const script = path.join(root, `${engine}.mjs`);
    if (ignoresSigterm) {
      fs.writeFileSync(script, [
        'process.on("SIGTERM", () => {});',
        'console.log(JSON.stringify({ ready: true }));',
        'setInterval(() => {}, 1000);',
      ].join("\n"));
    }
    const native = ignoresSigterm
      ? spawnNativeWaitOwner(process.execPath, ["--no-env-file", script], { env, stdio: "pipe" })
      : spawnNativeWaitOwner(binary, ["60"], { env, stdio: "pipe" });
    const waiter = captureProcessIdentity(native.pid!);
    const nativeClosed = new Promise<void>(resolve => native.once("close", () => resolve()));
    const peer = spawn(binary, ["60"], { env, stdio: "ignore" });
    const peerIdentity = captureProcessIdentity(peer.pid!);
    let registry: AgentRegistry | undefined;
    let journal: RuntimeJournal | undefined;
    try {
      if (ignoresSigterm) {
        const [, ready] = await Promise.all([native.spawnReady, fixtureReport<{ ready: boolean }>(native, "orphan native CLI", [])]);
        expect(ready).toEqual({ ready: true });
      } else {
        await native.spawnReady;
      }
      const identity = captureProcessIdentity(native.pid!);
      expect(identity).not.toEqual(waiter);
      expect(observeAgentProcess(identity)).toBe("alive");
      if (condition === "absent-row") expect(fs.readlinkSync(`/proc/${identity.pid}/exe`)).toBe(fs.realpathSync(binary));
      native.retainExit(true);
      const file = fixtureRegistry(root, engine, identity, null);
      const key = { engine, sessionId: FIXTURE_SESSION } as const;
      const keyId = `${engine}:${FIXTURE_SESSION}`;
      const entry = file.entries[keyId]!;
      const artifactPath = entry.artifactPath!;
      const records = fixtureRecords(engine);
      const writeTranscript = (rows: unknown[]) => fs.writeFileSync(artifactPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      writeTranscript([...records.open, ...records.close]);
      fs.utimesSync(artifactPath, new Date(FIXTURE_NOW), new Date(FIXTURE_NOW));
      file.conversations[FIXTURE_CONVERSATION]!.turn = { state: "terminal", source: "lifecycle", terminalAt: at(1000), observedAt: at(1000) };
      file.receipts[launchId] = {
        launchId, key, engine, transport: "structured", state: "completed", conversationId: FIXTURE_CONVERSATION,
        artifactPath, cwd: root, createdAt: at(0),
        spawnCapabilityDigest: createHash("sha256").update(capability).digest("hex"),
        ...(condition === "absent-row" ? { hostSetup: { phase: "executing", processes: [identity] } } : {}),
      } as SpawnReceipt;
      entry.structuredHostOperationId = launchId;
      if (condition === "absent-row") delete file.entries[keyId];
      else if (condition !== "live-row") {
        if (condition === "other-live-row") {
          const another = FIXTURE_SESSION.slice(0, -1) + "c";
          file.entries[`${engine}:${another}`] = { ...entry, key: { engine, sessionId: another },
            artifactPath: path.join(root, "other.jsonl") };
        }
        entry.structuredHost = null;
        entry.status = "dead";
        if (condition !== "missing-launch-proof") entry.hostExitProcess = identity;
        if (condition === "ambiguous-owner") {
          entry.claimOwner = `structured-host:${JSON.stringify({ pid: waiter.pid, startIdentity: waiter.startIdentity })}`;
        }
      }
      if (condition === "probe-limit") {
        for (let index = 0; index < 64; index++) {
          const sessionId = `fixture-unrelated-${index}`;
          file.entries[`${engine}:${sessionId}`] = { ...entry, key: { engine, sessionId },
            artifactPath: path.join(root, `${sessionId}.jsonl`), hostExitProcess: undefined };
        }
      }
      const filename = path.join(root, "registry.json");
      let entryReads = 0;
      let ownerReads = 0;
      let ownerReadsWhileWriting = 0;
      const censusSize = condition === "owner-census-32" ? 32 : condition === "owner-census-512" ? 512 : 0;
      const options = { sqliteMode: "sqlite", sqliteFilename: path.join(root, "registry.sqlite"),
        onSqliteRowPayloadRead: (collection: string, count: number) => {
          if (collection === "entries") entryReads += count;
          if (collection === "deliveryOperationOwners") ownerReads += count;
        },
      } as const;
      fs.writeFileSync(filename, JSON.stringify(file));
      registry = new AgentRegistry(filename, undefined, undefined, options);
      registry.agentStateRead(() => undefined);
      entryReads = 0;
      journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true, now: () => now });
      journal.append({ scope: { type: "session", id: FIXTURE_CONVERSATION }, kind: "session-status", payload: {
        conversationId: FIXTURE_CONVERSATION, sessionKey: key, artifactPath, cwd: root,
        hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
        host: condition === "dead-session" ? "dead" : "hosted",
        turn: condition === "dead-session" ? "unknown" : "idle", activeTurnId: null, provenance: "structured",
        writerClaim: condition === "dead-session" ? null : `fixture-writer-${engine}`,
      } });
      if (condition === "open-journal" || condition === "probe-limit") journal.executeOperation({ kind: "spawn", operationId: launchId, idempotencyKey: launchId,
        conversationId: FIXTURE_CONVERSATION, engine, cwd: root, prompt: "fixture" });
      if (condition === "other-runtime-work") {
        journal.executeOperation({ kind: "send", operationId: "fixture-pending-send",
          idempotencyKey: "fixture-pending-send", conversationId: FIXTURE_CONVERSATION, text: "fixture" });
        expect(journal.readSession({ conversationId: FIXTURE_CONVERSATION })?.retirementBlocked).toBe(true);
      }
      const activeRegistry = registry;
      if (censusSize) {
        const template = activeRegistry.recordDirectAdmission({ handOff: {
          conversationId: FIXTURE_CONVERSATION, clientMessageId: "fixture-owner-template",
          command: { kind: "send", policy: "queue" }, text: "fixture input", contentDigest: null,
          evidenceText: "fixture input", evidenceImageCount: 0,
        } })!;
        activeRegistry.agentStateWrite(snapshot => {
          delete snapshot.deliveryOperationOwners[template.command.operationId];
          for (let index = 0; index < censusSize; index++) {
            const operationId = `fixture-unrelated-delivery-${index}`;
            const unrelated = `conversation_unrelated_${index}` as const;
            snapshot.deliveryOperationOwners[operationId] = {
              ...template, command: { ...template.command, operationId }, deliveryId: operationId,
              clientMessageId: operationId, conversationId: unrelated, runtimeConversationId: unrelated,
            };
          }
        });
        ownerReads = 0;
      }
      let writerAdmissions = 0;
      const pendingDelivery = condition === "pending-direct-delivery-origin" || condition === "pending-direct-delivery-runtime";
      let directOperation: string | null = null;
      if (condition === "writer-admission" || pendingDelivery || censusSize || condition.startsWith("late-before-")) {
        const admit = activeRegistry.deliveryWriteOrBusy.bind(activeRegistry);
        activeRegistry.deliveryWriteOrBusy = (correlation, write) => {
          if (correlation.label === "registry.unregistered-agent-stop") {
            writerAdmissions++;
            if (condition === "late-before-term" || condition === "late-before-escalation" && writerAdmissions === 2) {
              journal!.append({ scope: { type: "session", id: FIXTURE_CONVERSATION }, kind: "delta",
                payload: { turnId: "closed-turn", text: "delayed output" } });
            }
            if (condition === "writer-admission") {
              activeRegistry.upsert({ ...entry, status: "live", claimOwner: `structured-host:${JSON.stringify(waiter)}` });
            } else if (pendingDelivery && directOperation === null) {
              const owner = activeRegistry.recordDirectAdmission({ handOff: {
                conversationId: FIXTURE_CONVERSATION, clientMessageId: "fixture-direct-delivery",
                command: { kind: "send", policy: "queue" }, text: "fixture direct delivery",
                contentDigest: null, evidenceText: "fixture direct delivery", evidenceImageCount: 0,
              } })!;
              const operation = owner.command.operationId;
              directOperation = operation;
              // Each identity must protect the orphan independently.
              activeRegistry.agentStateWrite(snapshot => {
                const persisted = snapshot.deliveryOperationOwners[operation]!;
                if (condition === "pending-direct-delivery-origin") persisted.runtimeConversationId = "conversation_fixture_other";
                else persisted.conversationId = "conversation_fixture_other";
              });
            }
          }
          return admit(correlation, () => {
            const before = ownerReads;
            try { return write(); }
            finally {
              if (correlation.label === "registry.unregistered-agent-stop") ownerReadsWhileWriting += ownerReads - before;
            }
          });
        };
      }
      let ready = true;
      let sessionReads = 0;
      let pulled = 0;
      let operationReads = 0;
      let failedDrainOnce = false;
      let observedSurvivor = false;
      const ports = {
        readSignalSession: (id: string) => readIdleJournalSession(id, undefined, { ...process.env, LLV_RUNTIME_JOURNAL: path.join(root, "runtime.sqlite") }),
        registry, idleMs, now: () => now, ready: () => ready, noLocalWork: () => true, treeIdle: treeHasOnlyMcpChildren,
        observeExit: condition === "survives-sigkill" ? (target: typeof identity) => {
          const alive = observeAgentProcess(target);
          if (readHostExit(target)?.stop?.signal === "SIGKILL") {
            // Simulate a kernel that still reports the target alive after the
            // real signal. Discovery and signal authorization stay real.
            observedSurvivor = true;
            return "alive" as const;
          }
          return alive;
        } : undefined,
        pids: { [Symbol.asyncIterator]: async function* () {
          const candidates = condition === "probe-limit"
            ? Array<number>(5).fill(identity.pid)
            : [peerIdentity.pid, identity.pid];
          for (const pid of candidates) {
            pulled++;
            yield pid;
          }
        } },
        attemptId: (() => { let sequence = 0; return () => `fixture-attempt-${++sequence}`; })(),
        client: {
          command: async (command: RuntimeOperationCommand) => {
            if (condition === "send-wins-runtime-admission") journal!.executeOperation({
              kind: "send", operationId: "fixture-boundary-send", idempotencyKey: "fixture-boundary-send",
              conversationId: FIXTURE_CONVERSATION, text: "boundary send",
            });
            return journal!.executeOperation(command);
          },
          transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
            const [id, status, details, options] = args;
            if (condition === "drain-fails-kill-before-signal" && !failedDrainOnce
              && id.startsWith(`unregistered-retirement-${launchId}-`) && status === "delivering") {
              failedDrainOnce = true;
              journal!.transitionOperation(id, "failed", { reason: "fixture-drain-refused" }, { fromStatuses: ["queued"] });
            }
            return journal!.transitionOperation(id, status, details, options);
          },
          operationStatus: async (id: string) => {
            operationReads++;
            return journal!.currentRetryResult(id);
          },
          readSession: async (request: { conversationId?: string; artifactPath?: string }) => {
            if (++sessionReads === 1) {
              if (condition === "replacement-owner") activeRegistry.upsert({ ...entry, status: "live",
                claimOwner: `structured-host:${JSON.stringify(waiter)}` });
              if (condition === "resumed-turn") writeTranscript([...records.open, ...records.close,
                ...(engine === "codex" ? [{ type: "event_msg", timestamp: at(1500),
                  payload: { type: "task_started", turn_id: "fixture-reopened" } }] : records.open)]);
              if (condition === "release-changed") ready = false;
            }
            return journal!.readSession(request);
          },
        },
      };
      const outcomes = await reconcileUnregisteredAgentProcesses(ports);
      if (condition === "probe-limit") {
        expect(operationReads).toBe(4);
        expect(pulled).toBe(4);
        expect(entryReads).toBeLessThan(32);
      }
      if (["dead-row", "absent-row", "other-runtime-work", "replacement-owner", "resumed-turn", "release-changed", "writer-admission", "send-wins-runtime-admission"].includes(condition)) {
        expect(sessionReads).toBeGreaterThan(0);
      }
      if (condition === "writer-admission" || censusSize) expect(writerAdmissions).toBe(1);
      if (censusSize) {
        expect(ownerReadsWhileWriting).toBe(0);
        expect(ownerReads).toBe(0);
      }
      expect(observeAgentProcess(peerIdentity)).toBe("alive");
      expect(readHostExit(peerIdentity)?.stop).toBeNull();
      if (condition === "late-before-term" || condition === "late-before-escalation") {
        const escalated = condition === "late-before-escalation";
        expect(observeAgentProcess(identity)).toBe("alive");
        expect(readHostExit(identity)?.stop?.signal ?? null).toBe(escalated ? "SIGTERM" : null);
        expect(outcomes.map(row => row.outcome)).toEqual(escalated ? ["unresolved"] : []);
      } else if (ignoresSigterm) {
        const survived = condition === "survives-sigkill";
        expect(observedSurvivor).toBe(survived);
        expect(outcomes).toEqual([{ launchId, key: keyId, process: identity, outcome: survived ? "unresolved" : "stopped" }]);
        const attempt = journal.snapshot().recentOperations.find(row => row.operationId.startsWith(`unregistered-retirement-${launchId}-`));
        expect(attempt).toBeDefined();
        const result = journal.operationResult(attempt!.operationId);
        expect(result?.receipt).toMatchObject(survived
          ? { status: "failed", reason: "orphan process did not exit after retirement signals" }
          : { status: "delivered" });
        await nativeClosed;
        expect(observeAgentProcess(waiter)).toBe("dead");
        expect(observeAgentProcess(identity)).toBe("dead");
        expect(readHostExit(identity)).toMatchObject({ stop: { operationId: launchId,
          path: "unregistered-agent-reconciliation", signal: "SIGKILL" }, exit: { signal: "SIGKILL" } });
      } else if (pendingDelivery) {
        expect(writerAdmissions).toBe(1);
        expect(directOperation).not.toBeNull();
        expect(outcomes).toEqual([]);
        expect(observeAgentProcess(identity)).toBe("alive");
        expect(readHostExit(identity)?.stop).toBeNull();
        expect(journal.operationResult(directOperation!)?.receipt).toBeUndefined();
        expect(activeRegistry.settleDirectAdmission(directOperation!, "failed", "fixture send settled", "lost"))
          .toMatchObject({ terminalState: "failed" });
        expect(await reconcileUnregisteredAgentProcesses(ports))
          .toEqual([{ launchId, key: keyId, process: identity, outcome: "stopped" }]);
        await nativeClosed;
        expect(readHostExit(identity)).toMatchObject({ stop: { operationId: launchId, signal: "SIGTERM" } });
      } else if (censusSize || condition === "dead-row" || condition === "dead-session" || condition === "absent-row") {
        expect(outcomes).toEqual([{ launchId, key: keyId, process: identity, outcome: "stopped" }]);
        expect(journal.snapshot().recentOperations.find(row => row.operationId.startsWith(`unregistered-retirement-${launchId}-`))?.status)
          .toBe("delivered");
        // A delivered kill makes this generation dead; once its successor
        // host is recorded, the orphan retirement must no longer reserve it.
        journal.append({ scope: { type: "session", id: FIXTURE_CONVERSATION }, kind: "session-status", payload: {
          conversationId: FIXTURE_CONVERSATION, sessionKey: key, host: "hosted", turn: "idle", activeTurnId: null,
          writerClaim: `fixture-replacement-${engine}`,
        } });
        expect(journal.executeOperation({ kind: "send", operationId: "fixture-after-orphan-stop",
          idempotencyKey: "fixture-after-orphan-stop", conversationId: FIXTURE_CONVERSATION, text: "continue", policy: "queue" })
          .receipt).toMatchObject({ status: "queued" });
        await nativeClosed;
        expect(observeAgentProcess(waiter)).toBe("dead");
        expect(observeAgentProcess(identity)).toBe("dead");
        expect(readHostExit(identity)).toMatchObject({ stop: { operationId: launchId,
          path: "unregistered-agent-reconciliation", signal: "SIGTERM" }, exit: { signal: "SIGTERM" } });
      } else {
        expect(outcomes).toEqual([]);
        expect(observeAgentProcess(identity)).toBe("alive");
        expect(readHostExit(identity)?.stop).toBeNull();
        if (condition === "drain-fails-kill-before-signal") {
          const failed = journal.snapshot().recentOperations.find(row => row.operationId.startsWith(`unregistered-retirement-${launchId}-`));
          expect(failed)
            .toMatchObject({ status: "failed", reason: "fixture-drain-refused" });
          expect(journal.operationResult(failed!.operationId)?.receipt.status).toBe("failed");
          const retry = await reconcileUnregisteredAgentProcesses(ports);
          expect(retry).toEqual([{ launchId, key: keyId, process: identity, outcome: "stopped" }]);
          const attempts = journal.snapshot().recentOperations.filter(row => row.operationId.startsWith(`unregistered-retirement-${launchId}-`));
          expect(attempts.map(row => row.status)).toContain("delivered");
          expect(new Set(attempts.map(row => row.operationId)).size).toBeGreaterThan(1);
        }
      }
    } finally {
      try {
        await Promise.all([stopFixtureProcess(peer), (async () => {
          try { await native.abortLaunch(); await nativeClosed; }
          finally { await stopFixtureIdentity(waiter); }
        })()]);
      } finally {
        journal?.close();
        registry?.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }, 15_000);
}
