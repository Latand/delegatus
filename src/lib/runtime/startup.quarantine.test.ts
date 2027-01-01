import { AsyncResource } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { FakeEngineHost, createFakeDeliveryLedger } from "./fixtures/fakeEngineHost";
import path from "node:path";
import { expect, setSystemTime, spyOn, test } from "bun:test";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, type AgentRegistryEntry } from "@/lib/agent/registry";
import type { BoardTask } from "@/lib/tasks/types";
import { startupRowRetries, type StartupRowRetry } from "./startupRowRetries";
import { procBackend } from "@/lib/proc";
import { RuntimeJournal } from "@/runtime-host/journal";

import { type RuntimeHostClient } from "./client";
import type { StructuredStartupDependencies } from "./startup";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { interruptionObligationDirectory, interruptionObligationStore } from "./interruptionObligations";
import { addStructuredRestartConversation, projectHostedRestart, waitFor } from "./startupRecipient.fixture";
import { adoptClaudeRegistryHosts } from "./registry";
import { restartCutEvidenceHolds, restartCutEvidenceUnresolved } from "./restartCutHold";

const { adoptStructuredHostsAtStartup, structuredStartupDeferral } = await import(
  process.env.STARTUP_ADOPTION_MINIFIED_MODULE ?? "./startup"
) as typeof import("./startup");

/* #2761: a successor's startup pass can reach a live worker's row while the
   incumbent still owns it, skip it, and find it released by the incumbent's
   demotion before the pass ends. That row was handed over to this release; it
   must make the pass retry, not wait for on-demand hosting the way a row whose
   engine is long gone does (#1364). Seen in the candidate gate's hand-over
   rehearsal, where the worker stayed unhosted for the rest of the run. */

function runtimeJournalClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    readSession: async (identity) => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    append: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId, options) => options?.currentRetryLeaf
      ? journal.currentRetryResult(operationId)
      : journal.operationResult(operationId),
    retryOperation: async (operationId, nextIdempotencyKey, options) =>
      journal.retryOperation(operationId, nextIdempotencyKey, options),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details) => journal.transitionOperation(operationId, status, details),
  } as RuntimeHostClient;
}

/** A Codex row the adopter passes over this pass: still claimed by a live
    Viewer, its engine released, in the given hand-over state. */
function passedOverRow(registry: AgentRegistry, directory: string, sessionId: string, status: "unhosted" | "dead", pendingAction: "handoff" | null) {
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify({ payload: { type: "user_message" }, timestamp: new Date().toISOString() })}\n`);
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: null,
    launchProfile,
    turn: { state: "busy", source: "lifecycle", terminalAt: null },
    observedAt: new Date().toISOString(),
  }]);
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: null,
    launchProfile,
    status,
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 8,
      protocolVersion: "test",
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    /* The claim the adopter is refused on: this test process, alive. */
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) })}`,
    pendingAction,
  });
}


test("one blocked row completes boot and sixty subsequent admissions reuse it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-quarantine-hour-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  passedOverRow(registry, directory, "25300000-0000-0000-0000-000000000072", "unhosted", "handoff");
  let refreshes = 0;
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => { refreshes++; },
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, adoptClaude: async () => [],
    schedule: () => ({ unref() {} }),
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
  };
  try {
    for (let minute = 0; minute < 60; minute++) await adoptStructuredHostsAtStartup(dependencies);
    expect(refreshes).toBe(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["delivered", "rejected"] as const)("a pending send on a row retry resumes the turn once after a failed claim (send %s)", async outcome => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-retry-owners-"));
  let owners = 0;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite",
    onSqliteRowPayloadRead(collection, count) { if (collection === "deliveryOperationOwners") owners += count; },
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const scheduled: { callback: () => void; delay: number }[] = [];
  setSystemTime(new Date("2026-10-19T00:00:00Z"));
  try {
    const other = registry.ensureConversation("claude", path.join(directory, "other.jsonl"), null);
    const archivedOwners = 64;
    for (let index = 0; index < archivedOwners; index++) {
      const row = registry.holdDelivery(other.id, "old message", `old-send-${index}`);
      registry.recordDeliveryOutcome(row.id, "delivered");
    }
    expect(registry.archiveInactiveRows(500)).toBeGreaterThanOrEqual(archivedOwners);
    const sessionId = ["f2000000", "0000", "4000", "8000", outcome === "delivered" ? "000000000075" : "000000000076"].join("-");
    const hostKey = `claude:${sessionId}`;
    const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
      engine: "claude", sessionId, status: "idle", turn: "idle",
    });
    const store = interruptionObligationStore(interruptionObligationDirectory(registry.filename));
    const { obligation } = store.record({
      engine: "claude", conversationId: conversation.id, path: artifactPath, hostKey,
      claimEpoch: 3, turnRef: "cut-turn", owner: null, seat: null, checkpoint: { lastEventAt: null, lastEventKind: null },
      boundary: "release-cut", reason: "viewer-release", recordedAt: new Date(Date.now() - 2_000).toISOString(),
    });
    projectHostedRestart(journal, "claude", conversation.id, sessionId, directory, artifactPath);
    const operationId = "pending-follow-up";
    journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: conversation.id, text: "follow up", policy: "queue" });
    const ledger = createFakeDeliveryLedger();
    const host = Object.assign(new FakeEngineHost(ledger), {
      onStateChange: () => () => {}, setWriterFence: () => {}, onEvent: () => () => {},
    });
    const sends = spyOn(host, "send");
    let attempts = 0;
    const retries = startupRowRetries(registry);
    const client = runtimeJournalClient(journal);
    // Distinguish the row timer from the one-second evidence probe.
    await retries.failed(hostKey, "incumbent-owned", Date.now() + 500);
    const boot = () => adoptStructuredHostsAtStartup({
      registry, client, interruptions: store, orchestratorSeats: () => [],
      refreshTranscriptState: async () => {}, pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async () => [], resolveClaudeOwner: () => null,
      adoptClaude: (store, optionsFor, env, shouldAdopt, processed, hooks) => adoptClaudeRegistryHosts(
        store, optionsFor, { ...env, NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, shouldAdopt, processed, {
          ...hooks,
          claimHost: async (entry, owner) => {
            if (++attempts === 1) throw new Error("first claim refused");
            return hooks!.claimHost!(entry, owner);
          },
          adoptHost: async () => host as never,
        }),
      schedule: (callback, delay) => { scheduled.push({ callback, delay }); return {}; },
    });
    await boot();
    expect(attempts).toBe(0);
    const retry = (delay: number) => {
      const index = scheduled.findIndex(task => task.delay === delay);
      expect(index).toBeGreaterThanOrEqual(0);
      setSystemTime(Date.now() + delay);
      scheduled.splice(index, 1)[0]!.callback();
    };
    owners = 0;
    retry(1_500);
    await waitFor(() => retries.get(hostKey)?.attempts === 2 && scheduled.some(task => task.delay === 2_000), 2_000);
    expect(retries.get(hostKey)).toMatchObject({ attempts: 2, reason: "adoption-failed" });
    expect(attempts).toBe(1);
    expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
    expect(store.list().find(row => row.id === obligation.id)?.state).toBe("owed");
    expect(ledger.writes).toHaveLength(0);

    // Only a proven pre-dispatch failure leaves this turn needing a continuation.
    if (outcome === "rejected") journal.transitionOperation(operationId, "rejected", { reason: "fenced before execution" });
    retry(2_000);
    await waitFor(() => ledger.writes.length > 0, 2_000);
    expect(attempts).toBe(2);
    await boot();
    if (outcome === "delivered") {
      // Delivery can settle after the adoption pass read the pending send.
      // Let the scheduled reconciliation observe it under the original key.
      await waitFor(() => journal.operationResult(operationId)?.receipt.status === "delivered", 2_000);
      if (retries.get(hostKey)) {
        retry(60_000);
        await waitFor(() => !retries.get(hostKey), 2_000);
        await boot();
      }
    }
    expect(attempts).toBe(2);
    expect(retries.get(hostKey)).toBeUndefined();
    // A continuation creates its own delivery owner. Neither path should
    // read the archive to decide whether to enqueue it.
    expect(owners).toBeLessThan(archivedOwners);
    expect(sends).toHaveBeenCalledTimes(1);
    expect(ledger.writes).toHaveLength(1);
    const cut = store.list().find(row => row.id === obligation.id);
    if (outcome === "delivered") {
      expect(owners).toBe(0);
      expect(cut?.state).toBe("discharged");
      expect(ledger.writes[0]).toMatchObject({ id: operationId, text: "follow up" });
      expect(journal.snapshot().recentOperations.map(receipt => receipt.operationId)).toEqual([operationId]);
      expect(journal.operationResult(operationId)?.receipt.status).toBe("delivered");
    } else {
      expect(cut?.operationId).toBe(ledger.writes[0]!.id);
      expect(cut?.attempts).toBe(1);
    }
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    setSystemTime();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("a scheduled row retry releases the completed startup pass snapshot", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-retention-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const id = "25300000-0000-0000-0000-000000000074";
  passedOverRow(registry, directory, id, "unhosted", "handoff");
  const callbacks: Array<() => void> = [];
  let firstSnapshot: WeakRef<ReturnType<AgentRegistry["readOnlySnapshot"]>> | undefined;
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  registry.prepareReadOnlySnapshot = async (...args) => {
    const value = await prepare(...args);
    firstSnapshot ??= new WeakRef(value);
    return value;
  };
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => {}, resolveCodexOwner: () => null,
    resolveClaudeOwner: () => null, adoptClaude: async () => [],
    schedule: callback => { callbacks.push(callback); return { unref() {} }; },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(callbacks.length).toBeGreaterThan(0);
    expect(firstSnapshot).toBeDefined();
    const entry = registry.readOnlySnapshot().entries[`codex:${id}`]!;
    registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, eventCursor: entry.structuredHost!.eventCursor + 1 } });
    registry.readOnlySnapshot();
    for (let i = 0; i < 4; i++) { await Bun.sleep(1); Bun.gc(true); }
    await Bun.sleep(1);
    expect(firstSnapshot!.deref()).toBeUndefined();
  } finally {
    callbacks.length = 0;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing rollout is retired once without blocking an unrelated startup adoption", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-missing-rollout-isolation-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  setSystemTime(new Date("2026-10-19T00:00:00Z"));
  try {
    const missingId = "25300000-0000-0000-0000-000000000080";
    const healthyId = "25300000-0000-0000-0000-000000000081";
    passedOverRow(registry, directory, missingId, "unhosted", "handoff");
    passedOverRow(registry, directory, healthyId, "unhosted", "handoff");
    const missingKey = `codex:${missingId}`;
    fs.unlinkSync(registry.readOnlySnapshot().entries[missingKey]!.artifactPath);
    for (const id of [missingId, healthyId]) {
      const key = `codex:${id}`;
      const entry = registry.readOnlySnapshot().entries[key]!;
      registry.upsert({ ...entry, claimOwner: null });
    }
    const attempts = new Map<string, number>();
    const ledger = createFakeDeliveryLedger();
    const host = Object.assign(new FakeEngineHost(ledger), {
      setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {},
    });
    const dependencies: StructuredStartupDependencies = {
      registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
      refreshTranscriptState: async () => {}, resolveCodexOwner: () => null,
      resolveClaudeOwner: () => null, adoptClaude: async () => [],
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      schedule: () => ({ unref() {} }),
      adoptCodexHost: async id => {
        attempts.set(id, (attempts.get(id) ?? 0) + 1);
        if (id === missingId) throw new Error("no rollout found for thread id fixture");
        return host as never;
      },
    };
    await adoptStructuredHostsAtStartup(dependencies);
    await adoptStructuredHostsAtStartup(dependencies);

    expect(attempts.get(missingId)).toBe(1);
    expect(attempts.get(healthyId)).toBe(1);
    expect(registry.readOnlySnapshot().entries[missingKey]).toMatchObject({
      status: "unhosted", pendingAction: "handoff", claimOwner: null,
      structuredHost: { process: null, ended: { reason: "missing-rollout" } },
    });
    expect(fs.existsSync(`${registry.filename}.startup-retries`)
      ? fs.readdirSync(`${registry.filename}.startup-retries`).filter(file => file.endsWith(".json"))
      : []).toEqual([]);
  } finally {
    setSystemTime();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Exercise the scheduler and its durable publication acknowledgement, including
// a second claim after the replacement itself has been acknowledged.
async function claimOnDueRetries(key: string, reason: "incumbent-owned" | "adoption-failed", tick: () => Promise<void>) {
  const { loadTasks, mutateTasks } = await import("@/lib/tasks/store");
  const { patchTask } = await import("@/lib/tasks/commands");
  const { statePath } = await import("@/lib/configDir");
  const file = statePath("tasks.json");
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  const current = () => {
    const active = cards().filter(task => task.status === "inbox");
    expect(active).toHaveLength(1);
    expect(active[0]!.text).toContain(reason);
    return active[0]!;
  };
  const claimed: BoardTask[] = [];
  for (const actor of ["operator", "agent"] as const) {
    const id = current().id;
    mutateTasks(tasks => {
      const edited = patchTask(tasks, id, { hold: { kind: "operator", note: "Await a decision" } },
        new Date(Date.now()).toISOString(), { actor, explicit: true });
      if (!edited.ok) throw new Error(edited.error);
      return { tasks: edited.tasks, result: undefined };
    }, file);
    const saved = cards().find(task => task.id === id)!;
    expect(saved.status).toBe("blocked");
    claimed.push(saved);
    await tick();
    expect(current().id).not.toBe(id);
  }
  const notice = current();
  await tick();
  expect(current()).toEqual(notice);
  return () => {
    expect(cards()).toHaveLength(3);
    for (const saved of claimed) expect(cards().find(task => task.id === saved.id)).toEqual(saved);
    expect(cards().find(task => task.id === notice.id)?.status).toBe("done");
  };
}

test.skipIf(process.platform === "win32").each(["missing-rollout", "transient"])("%s with a live socket owner settles safely", async refusal => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-q-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "25300000-0000-0000-0000-000000000073";
  const key = `codex:${sessionId}`;
  passedOverRow(registry, directory, sessionId, "unhosted", "handoff");
  const prior = registry.readOnlySnapshot().entries[key]!;
  fs.unlinkSync(prior.artifactPath);
  registry.upsert({ ...prior, claimOwner: null, status: "live", structuredHost: { ...prior.structuredHost!, endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid) } });
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const scheduled: { callback: () => void; delay: number }[] = [];
  const logs = spyOn(console, "error");
  let attempts = 0;
  let refreshes = 0;
  let recover = false;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {} });
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => { refreshes++; },
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, adoptClaude: async () => [],
    schedule: (callback, delay) => { scheduled.push({ callback, delay }); return { unref() {} }; },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adoptCodexHost: async () => { attempts++; if (!recover) throw new Error(refusal === "missing-rollout" ? "no rollout found for thread id fixture" : "temporary app-server failure"); return host as never; },
  };
  const retryRecord = () => {
    try {
      return fs.readdirSync(`${registry.filename}.startup-retries`).filter(file => file.endsWith(".json"))
        .map(file => JSON.parse(fs.readFileSync(path.join(`${registry.filename}.startup-retries`, file), "utf8")))
        .find(row => row.key === key);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  const tick = async () => {
    const task = scheduled.shift(); expect(task).toBeDefined();
    clock += task!.delay; task!.callback();
    const deadline = performance.now() + 3000;
    while (scheduled.length === 0 && retryRecord() && performance.now() < deadline) await Bun.sleep(1);
    // Join the startup promise before inspecting publication or cleanup.
    await adoptStructuredHostsAtStartup(dependencies);
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(attempts).toBe(1);
    if (refusal === "missing-rollout") {
      expect(registry.readOnlySnapshot().entries[key]).toMatchObject({ status: "unhosted", claimOwner: null,
        structuredHost: { process: null, ended: { reason: "missing-rollout" } } });
      expect(retryRecord()).toBeUndefined();
      expect(scheduled).toHaveLength(0);
      // The app-server may serve other threads. Retirement sends it no signal.
      expect(procBackend.processIdentity(process.pid)).toBeTruthy();
      for (let read = 0; read < 5; read++) await adoptStructuredHostsAtStartup(dependencies);
      expect(attempts).toBe(1);
      return;
    }
    expect(retryRecord()).toMatchObject({ reason: "adoption-failed", attempts: 1, quarantined: false });
    await tick(); await tick();
    expect(retryRecord()).toMatchObject({ reason: "adoption-failed", attempts: 3, quarantined: true });
    expect(logs.mock.calls.some(([message, detail]) => String(message).includes("row quarantined")
      && (detail as { key?: string; reason?: string } | undefined)?.key === key
      && (detail as { reason?: string }).reason === "adoption-failed")).toBe(true);
    const { loadTasks } = await import("@/lib/tasks/store");
    const { statePath } = await import("@/lib/configDir");
    const card = loadTasks(statePath("tasks.json")).find(task => task.text.includes(key));
    expect(card?.text).toContain("adoption-failed");
    expect(card?.dueAt).toBeUndefined(); expect(card?.dueTz).toBeUndefined();
    expect(refreshes).toBe(1);
    // Neither quarantine nor a failed attach retires the live owner.
    expect(registry.readOnlySnapshot().entries[key]!.structuredHost?.process?.pid).toBe(process.pid);
    const checkRecovery = await claimOnDueRetries(key, "adoption-failed", tick);
    recover = true;
    fs.writeFileSync(prior.artifactPath, JSON.stringify({ payload: { type: "user_message" }, timestamp: "2026-10-16T12:00:00Z" }) + "\n");
    await tick();
    expect(attempts).toBe(7);
    expect(retryRecord()).toBeUndefined();
    checkRecovery();
    for (let read = 0; read < 5; read++) await adoptStructuredHostsAtStartup(dependencies);
    expect(attempts).toBe(7);
    expect(refreshes).toBe(1);
    expect(scheduled).toHaveLength(0);
  } finally {
    logs.mockRestore(); now.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/* A row timer fires after the pass that armed it has ended. The pass's own
   five-minute deadline must not reach it: the timer checks only that the
   release is still active, and the pass it starts carries a fresh deadline. */
test.each([false, true])("a row timer delayed past the pass deadline still retries (retired: %p)", async retired => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-row-late-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "25300000-0000-0000-0000-000000000087";
  const key = `codex:${sessionId}`;
  passedOverRow(registry, directory, sessionId, "unhosted", "handoff");
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const realMonotonic = performance.now.bind(performance);
  let monotonicOffset = 0;
  const monotonic = spyOn(performance, "now").mockImplementation(() => realMonotonic() + monotonicOffset);
  const timers: { callback: () => void; delay: number }[] = [];
  let pipelineReads = 0;
  let active = true;
  let adoptions = 0;
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {} });
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => {}, resolveCodexOwner: () => null,
    resolveClaudeOwner: () => null, adoptClaude: async () => [],
    assertActive: () => { if (!active) throw new Error("release retired"); },
    pipelineEvidence: () => { pipelineReads++; return { settled: new Set(), deferred: new Set() }; },
    schedule: (callback, delay) => { timers.push({ callback, delay }); return {}; },
    adoptCodexHost: async () => { adoptions++; return host as never; },
  };
  const rows = startupRowRetries(registry) as unknown as { tail: Promise<unknown> };
  const fireLate = async () => {
    const timer = timers.shift(); expect(timer).toBeDefined();
    clock += Math.max(timer!.delay, 301_000); monotonicOffset += 301_000;
    timer!.callback();
    await rows.tail.catch(() => {});
    if (active) await adoptStructuredHostsAtStartup(dependencies);
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(timers).toHaveLength(1);
    expect(startupRowRetries(registry).get(key)).toMatchObject({ reason: "incumbent-owned", attempts: 1 });
    const readsAfterBoot = pipelineReads;
    if (retired) {
      active = false;
      await fireLate();
      expect(pipelineReads).toBe(readsAfterBoot);
      expect(timers).toHaveLength(0);
      return;
    }
    await fireLate();
    expect(pipelineReads).toBeGreaterThan(readsAfterBoot);
    expect(adoptions).toBe(0);
    expect(timers).toHaveLength(1);
    expect(startupRowRetries(registry).get(key)).toMatchObject({ reason: "incumbent-owned", attempts: 2 });
    await fireLate();
    expect(startupRowRetries(registry).get(key)).toMatchObject({ attempts: 3, noticePending: false });
    const checkRecovery = await claimOnDueRetries(key, "incumbent-owned", fireLate);
    // The incumbent lets go: the next late timer settles the row and arms nothing.
    registry.upsert({ ...registry.readOnlySnapshot().entries[key]!, claimOwner: null });
    await fireLate();
    expect(adoptions).toBe(1);
    checkRecovery();
    expect(startupRowRetries(registry).get(key)).toBeUndefined();
    expect(timers).toHaveLength(0);
  } finally {
    monotonic.mockRestore(); now.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an hour on the production scheduler contains one full pass and bounded row work", async () => {
  const { measureStartupRetries } = await import("../../../scripts/startup-retry-benchmark");
  const sample = await measureStartupRetries();
  expect(sample.fullPasses).toBe(1);
  expect(sample.rowPasses).toBeGreaterThan(0);
  expect(sample.rowPasses).toBeLessThanOrEqual(10);
  expect(sample.cpuMs).toBeGreaterThan(0);
});

test("startup warning attribution is confined to each physical record", async () => {
  const { countAttributedWarningRecords } = await import("../../../scripts/startup-retry-benchmark");
  const prefix = "[structured hosts] pipeline registry unreadable; deferring pipeline adoption";
  const valid = `${prefix} ${JSON.stringify({ pid: 31415, role: "viewer", error: "unavailable" })}`;
  const split = `${prefix} {\n  pid: 31415,\n  role: "viewer"\n}`;
  expect(countAttributedWarningRecords(`${valid}\n${split}\n`, prefix, 31415, "viewer"))
    .toEqual({ total: 2, attributed: 1 });
  expect(countAttributedWarningRecords(`${valid}\n`, prefix, 27182, "viewer"))
    .toEqual({ total: 1, attributed: 0 });
});

test("a row retry preserves another pipeline row's existing startup deferral", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-row-fence-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const blocked = "25300000-0000-0000-0000-000000000076";
  const fenced = "25300000-0000-0000-0000-000000000077";
  passedOverRow(registry, directory, blocked, "unhosted", "handoff");
  passedOverRow(registry, directory, fenced, "unhosted", "handoff");
  const fencedEntry = registry.readOnlySnapshot().entries[`codex:${fenced}`]!;
  const conversation = registry.conversationForPath(fencedEntry.artifactPath)!;
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const timers: { callback: () => void; delay: number }[] = [];
  let pipelineReads = 0;
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => {}, resolveCodexOwner: () => null,
    resolveClaudeOwner: () => null, adoptClaude: async () => [],
    pipelineEvidence: () => { pipelineReads++; return { settled: new Set(), deferred: new Set([conversation.id]) }; },
    schedule: (callback, delay) => { timers.push({ callback, delay }); return {}; },
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(structuredStartupDeferral()?.hostKeys).toEqual([`codex:${fenced}`]);
    const originalDeferralTimer = timers.at(-1)!;
    const rowTimer = timers.shift()!;
    clock += rowTimer.delay; rowTimer.callback();
    const deadline = performance.now() + 3000;
    while (timers.length < 2 && performance.now() < deadline) await Bun.sleep(1);
    await adoptStructuredHostsAtStartup(dependencies);
    expect(structuredStartupDeferral()?.hostKeys).toEqual([`codex:${fenced}`]);
    expect(registry.readOnlySnapshot().entries[`codex:${fenced}`]!.claimEpoch).toBe(3);
    expect(timers).toContain(originalDeferralTimer);
    const readsBeforeProbe = pipelineReads;
    const timerIndex = timers.indexOf(originalDeferralTimer);
    timers.splice(timerIndex, 1);
    originalDeferralTimer.callback();
    const probeDeadline = performance.now() + 3_000;
    while ((pipelineReads === readsBeforeProbe || structuredStartupDeferral()?.nextProbeMs === originalDeferralTimer.delay)
      && performance.now() < probeDeadline) await Bun.sleep(1);
    expect(pipelineReads).toBeGreaterThan(readsBeforeProbe);
  } finally {
    now.mockRestore(); await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a row retry preserves another row's unreadable restart-cut fence and recheck", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-row-restart-cut-fence-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const retrying = "25300000-0000-0000-0000-000000000080";
  const held = "25300000-0000-0000-0000-000000000081";
  const retryingKey = `codex:${retrying}`;
  const heldKey = `codex:${held}`;
  passedOverRow(registry, directory, retrying, "unhosted", "handoff");
  passedOverRow(registry, directory, held, "unhosted", "handoff");
  const heldEntry = registry.readOnlySnapshot().entries[heldKey]!;
  registry.upsert({ ...heldEntry, status: "live", claimOwner: null,
    structuredHost: { ...heldEntry.structuredHost!, process: null } });
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const scheduled: { callback: () => void; delay: number }[] = [];
  let ledgerReads = 0;
  let ledgerUnreadable = true;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), {
    setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {},
  });
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, adoptClaude: async () => [],
    refreshTranscriptState: async () => {},
    readHostTurnRecord: () => {
      ledgerReads++;
      return ledgerUnreadable ? { state: "unreadable", reason: "fixture ledger is unreadable" } : { state: "absent" };
    },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adoptCodexHost: async () => host as never,
    schedule: (callback, delay) => { scheduled.push({ callback, delay }); return {}; },
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(structuredStartupDeferral()?.hostKeys).toContain(heldKey);
    expect(restartCutEvidenceHolds(heldKey)).toBe(true);
    expect(restartCutEvidenceUnresolved(heldKey)).toBe(true);
    const originalDeferralTimer = scheduled.at(-1)!;
    const retry = scheduled.findIndex(task => task.delay === 1_000);
    expect(retry).toBeGreaterThanOrEqual(0);
    const [rowRetry] = scheduled.splice(retry, 1);

    const row = registry.readOnlySnapshot().entries[retryingKey]!;
    registry.upsert({ ...row, status: "live", claimOwner: null,
      structuredHost: { ...row.structuredHost!, process: null } });
    clock += rowRetry!.delay;
    rowRetry!.callback();
    const retryDeadline = performance.now() + 3_000;
    while (!structuredStartupDeferral()?.hostKeys.includes(retryingKey)
      && performance.now() < retryDeadline) await Bun.sleep(1);

    expect(structuredStartupDeferral()?.hostKeys).toContain(heldKey);
    expect(structuredStartupDeferral()?.hostKeys).toContain(retryingKey);
    expect(restartCutEvidenceHolds(heldKey)).toBe(true);
    expect(restartCutEvidenceUnresolved(heldKey)).toBe(true);
    expect(scheduled).toContain(originalDeferralTimer);
    const readsBeforeProbe = ledgerReads;
    const timerIndex = scheduled.indexOf(originalDeferralTimer);
    scheduled.splice(timerIndex, 1);
    originalDeferralTimer.callback();
    const probeDeadline = performance.now() + 3_000;
    while ((ledgerReads === readsBeforeProbe || structuredStartupDeferral()?.nextProbeMs === 1_000)
      && performance.now() < probeDeadline) await Bun.sleep(1);
    expect(ledgerReads).toBeGreaterThan(readsBeforeProbe);
    expect(restartCutEvidenceUnresolved(heldKey)).toBe(true);

    for (const key of [retryingKey, heldKey]) {
      const entry = registry.readOnlySnapshot().entries[key]!;
      registry.upsert({ ...entry, status: "dead", claimOwner: null,
        structuredHost: { ...entry.structuredHost!, process: null } });
    }
    ledgerUnreadable = false;
    const latestProbe = scheduled.at(-1)!;
    latestProbe.callback();
    const cleanupDeadline = performance.now() + 3_000;
    while (structuredStartupDeferral() !== null && performance.now() < cleanupDeadline) await Bun.sleep(1);
    expect(structuredStartupDeferral()).toBeNull();
  } finally {
    now.mockRestore(); await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an early row retry error publishes its quarantine reason when the third attempt fails", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-quarantine-early-error-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "25300000-0000-0000-0000-000000000078";
  const key = `codex:${sessionId}`;
  passedOverRow(registry, directory, sessionId, "unhosted", "handoff");
  let failRead = false;
  const client = runtimeJournalClient(journal);
  const originalRead = client.readSession;
  if (!originalRead) throw new Error("fixture runtime client has no session reader");
  let reads = 0;
  let refreshes = 0;
  client.readSession = async (...args) => {
    reads++;
    if (failRead) throw new Error("runtime session is temporarily unreadable");
    return originalRead(...args);
  };
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const scheduled: { callback: () => void; delay: number }[] = [];
  const logs = spyOn(console, "error");
  const dependencies: StructuredStartupDependencies = {
    registry, client, orchestratorSeats: () => [], resolveCodexOwner: () => null,
    resolveClaudeOwner: () => null, adoptClaude: async () => [],
    refreshTranscriptState: async () => { refreshes++; }, schedule: (callback, delay) => {
      scheduled.push({ callback, delay }); return {};
    }, pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
  };
  const retryRecord = () => {
    try {
      return fs.readdirSync(`${registry.filename}.startup-retries`).filter(file => file.endsWith(".json"))
        .map(file => JSON.parse(fs.readFileSync(path.join(`${registry.filename}.startup-retries`, file), "utf8")))
        .find(row => row.key === key);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  const fireNext = async (attempts: number) => {
    const task = scheduled.shift(); expect(task).toBeDefined();
    clock += task!.delay; task!.callback();
    const deadline = performance.now() + 3000;
    while ((retryRecord()?.attempts !== attempts || scheduled.length === 0
      || (attempts >= 3 && retryRecord()?.noticePending !== false)) && performance.now() < deadline) await Bun.sleep(1);
    expect(retryRecord()?.attempts).toBe(attempts);
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(retryRecord()).toMatchObject({ attempts: 1, quarantined: false });
    const row = registry.readOnlySnapshot().entries[key]!;
    registry.upsert({ ...row, status: "live", claimOwner: null, structuredHost: { ...row.structuredHost!, process: null } });
    failRead = true;
    await fireNext(2);
    await fireNext(3);
    const retry = retryRecord();
    expect(retry).toMatchObject({ attempts: 3, quarantined: true, reason: "adoption-failed", noticePending: false });
    expect(reads).toBeGreaterThan(0);
    const { loadTasks } = await import("@/lib/tasks/store");
    const { statePath } = await import("@/lib/configDir");
    const card = loadTasks(statePath("tasks.json")).filter(task => task.text.includes(key));
    expect(card).toHaveLength(1);
    expect(card[0]!.text).toContain("adoption-failed");
    expect(refreshes).toBe(1);
    expect(logs.mock.calls.some(([message, detail]) => String(message).includes("row quarantined")
      && (detail as { key?: string } | undefined)?.key === key)).toBe(true);
  } finally {
    logs.mockRestore(); now.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an unreadable restart-cut row installs capped pending-work admission on its row retry", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-quarantine-held-work-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "25300000-0000-0000-0000-000000000079";
  const key = `codex:${sessionId}`;
  passedOverRow(registry, directory, sessionId, "unhosted", "handoff");
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const scheduled: { callback: () => void; delay: number; due: number }[] = [];
  let adoptions = 0;
  let refreshes = 0;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), {
    setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {},
  });
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, adoptClaude: async () => [],
    refreshTranscriptState: async () => { refreshes++; },
    readHostTurnRecord: () => ({ state: "unreadable", reason: "fixture ledger is unreadable" }),
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adoptCodexHost: async () => { adoptions++; return host as never; },
    schedule: (callback, delay) => { scheduled.push({ callback, delay, due: clock + delay }); return {}; },
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    const row = registry.readOnlySnapshot().entries[key]!;
    registry.upsert({ ...row, status: "live", claimOwner: null, structuredHost: { ...row.structuredHost!, process: null } });
    const conversation = registry.conversationForPath(row.artifactPath)!;
    const queued = await enqueueStructuredMessage({
      path: row.artifactPath, conversationId: conversation.id, clientMessageId: "startup-held-work-message",
      operationId: "startup-held-work-operation", kind: "send", policy: "queue", turnId: null,
      text: "resume after restart-cut admission", hasImages: false,
    }, { enabled: () => true, client: () => null, registry: () => registry, requestMigrationTick: () => {}, progress: null });
    expect(queued).toMatchObject({ ok: true, outcome: "held" });
    const first = scheduled.shift(); expect(first).toBeDefined();
    clock += first!.delay; first!.callback();
    const deadline = performance.now() + 3000;
    while (structuredStartupDeferral() === null && performance.now() < deadline) await Bun.sleep(1);
    expect(structuredStartupDeferral()?.hostKeys).toContain(key);
    expect(restartCutEvidenceHolds(key)).toBe(true);
    expect(refreshes).toBe(1);
    expect(registry.readOnlySnapshot().heldDeliveries).not.toEqual({});

    while (structuredStartupDeferral()?.nextProbeMs !== 30_000 && clock - Date.parse("2026-10-16T12:00:00Z") < 120_000) {
      const previousProbe = structuredStartupDeferral()?.nextProbeMs;
      expect(previousProbe).toBeGreaterThan(0);
      const index = scheduled.findLastIndex(task => task.delay === previousProbe);
      expect(index).toBeGreaterThanOrEqual(0);
      const [next] = scheduled.splice(index, 1);
      clock = next!.due; next!.callback();
      const probeDeadline = performance.now() + 3000;
      while (structuredStartupDeferral()?.nextProbeMs === previousProbe && performance.now() < probeDeadline) await Bun.sleep(1);
      expect(structuredStartupDeferral()?.nextProbeMs).not.toBe(previousProbe);
    }
    expect(structuredStartupDeferral()?.nextProbeMs).toBe(30_000);
    expect(clock - Date.parse("2026-10-16T12:00:00Z")).toBeGreaterThanOrEqual(30_000);
    expect(adoptions).toBe(0);
    const cappedProbe = scheduled.findIndex(task => task.delay === 30_000);
    expect(cappedProbe).toBeGreaterThanOrEqual(0);
    const [probe] = scheduled.splice(cappedProbe, 1);
    clock = probe!.due; probe!.callback();
    const adoptionDeadline = performance.now() + 3000;
    while ((adoptions === 0 || restartCutEvidenceHolds(key)) && performance.now() < adoptionDeadline) await Bun.sleep(1);
    expect(adoptions).toBeGreaterThan(0);
    expect(restartCutEvidenceHolds(key)).toBe(false);
    expect(Object.values(registry.readOnlySnapshot().heldDeliveries).some(delivery =>
      delivery.text === "resume after restart-cut admission")).toBe(true);
  } finally {
    now.mockRestore(); await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


/* A real timer runs its callback in the async context that armed it, which
   carries the arming pass's read budget. The held-row probe fires after that
   pass's deadline and must read the registry under no deadline but its own. */
test("a held-row probe armed by an ended pass reads past that pass's deadline", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-held-probe-late-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "25300000-0000-0000-0000-000000000080";
  const key = `codex:${sessionId}`;
  passedOverRow(registry, directory, sessionId, "unhosted", "handoff");
  let clock = Date.parse("2026-10-16T12:00:00Z");
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const realMonotonic = performance.now.bind(performance);
  let monotonicOffset = 0;
  const monotonic = spyOn(performance, "now").mockImplementation(() => realMonotonic() + monotonicOffset);
  const logs = spyOn(console, "error");
  const scheduled: { callback: () => void; delay: number }[] = [];
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), {
    setWriterFence: () => {}, onEvent: () => () => {}, onStateChange: () => () => {},
  });
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, adoptClaude: async () => [],
    refreshTranscriptState: async () => {},
    readHostTurnRecord: () => ({ state: "unreadable", reason: "fixture ledger is unreadable" }),
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adoptCodexHost: async () => host as never,
    // As setTimeout does, keep the arming context for the callback.
    schedule: (callback, delay) => { scheduled.push({ callback: AsyncResource.bind(callback), delay }); return {}; },
  };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    const row = registry.readOnlySnapshot().entries[key]!;
    registry.upsert({ ...row, status: "live", claimOwner: null, structuredHost: { ...row.structuredHost!, process: null } });
    const first = scheduled.shift(); expect(first).toBeDefined();
    clock += first!.delay; first!.callback();
    const deadline = performance.now() + 3000;
    while (structuredStartupDeferral() === null && performance.now() < deadline) await Bun.sleep(1);
    expect(restartCutEvidenceHolds(key)).toBe(true);
    const previousProbe = structuredStartupDeferral()!.nextProbeMs;
    const index = scheduled.findLastIndex(task => task.delay === previousProbe);
    expect(index).toBeGreaterThanOrEqual(0);
    const [probe] = scheduled.splice(index, 1);
    clock += probe!.delay; monotonicOffset += 301_000;
    logs.mockClear();
    probe!.callback();
    const probeDeadline = performance.now() + 3000;
    while (structuredStartupDeferral()?.nextProbeMs === previousProbe && performance.now() < probeDeadline) await Bun.sleep(1);
    expect(structuredStartupDeferral()?.nextProbeMs).not.toBe(previousProbe);
    expect(logs.mock.calls.filter(([message]) => String(message).includes("probe failed"))).toEqual([]);
  } finally {
    logs.mockRestore(); monotonic.mockRestore(); now.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["fresh", "legacy"])("%s missing rollout retires after one app-server refusal and stays retired across boot", async mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-terminal-"));
  try {
    const first = await rolloutBoot(directory, mode);
    expect(first.attempts, JSON.stringify(first)).toBe(1);
    expect(first.entry).toMatchObject({ status: "unhosted", claimOwner: null, structuredHost: {
      process: null, endpoint: "stdio:released", ended: { reason: "missing-rollout" },
    } });
    expect(first.timers).toEqual([]);
    expect(first.tasks.every((task: { status: string }) => task.status === "done")).toBe(true);
    expect(first.tasks).toHaveLength(mode === "legacy" ? 1 : 0);
    const restarted = await rolloutBoot(directory, mode);
    expect(restarted.attempts).toBe(1);
    expect(restarted.timers).toEqual([]);
    expect(restarted.stderr).not.toContain("boot adoption of");
    expect(restarted.entry.status).toBe("unhosted");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 20000);

interface RolloutBootResult {
  entry: AgentRegistryEntry;
  retry?: StartupRowRetry;
  tasks: BoardTask[];
  attempts: number;
  timers: number[];
  stderr: string;
}

async function rolloutBoot(directory: string, mode: string, reason = "missing", clock = Date.parse("2026-10-19T00:00:00Z")): Promise<RolloutBootResult> {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/startupRollout.ts"), mode, directory, reason, String(clock)], {
    env: { ...process.env, LLV_STATE_OWNER: undefined, LLV_STATE_DIR: path.join(directory, "state"),
      HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), TMPDIR: directory,
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr).toBe(0);
  return { ...JSON.parse(stdout.trim().split("\n").at(-1)!), stderr };
}

test("a transient app-server refusal keeps its durable retry across process restarts", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-transient-"));
  const clock = Date.parse("2026-10-19T00:00:00Z");
  try {
    const first = await rolloutBoot(directory, "fresh", "transient", clock);
    expect(first.attempts, first.stderr).toBe(1);
    expect(first.entry.status).toBe("dead");
    expect(first.entry.structuredHost?.ended).toBeUndefined();
    expect(first.timers).toEqual([1000]);
    const early = await rolloutBoot(directory, "fresh", "transient", clock);
    expect(early.attempts).toBe(1);
    expect(early.timers).toEqual([1000]);
    const due = await rolloutBoot(directory, "fresh", "transient", clock + 1000);
    expect(due.attempts).toBe(2);
    expect(due.timers).toEqual([2000]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 20000);

test("a refused terminal notice closure survives restart and retries only cleanup", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-notice-"));
  try {
    const refused = await rolloutBoot(directory, "refused-notice");
    expect(refused.attempts).toBe(1);
    expect(refused.entry.status).toBe("unhosted");
    expect(refused.retry).toMatchObject({ reason: "missing-rollout", resolved: true });
    expect(refused.tasks).toHaveLength(1);
    expect(refused.tasks[0]!.status).toBe("inbox");
    expect(refused.timers).toEqual([1000]);
    const restarted = await rolloutBoot(directory, "resolve-notice");
    expect(restarted.attempts).toBe(1);
    expect(restarted.entry.status).toBe("unhosted");
    expect(restarted.retry).toBeUndefined();
    expect(restarted.tasks[0]!.status).toBe("done");
    expect(restarted.timers).toEqual([]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 20000);

test("a missing-rollout reply cannot retire a replacement writer admitted during the await", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-replaced-"));
  try {
    const result = await rolloutBoot(directory, "replaced");
    expect(result.attempts).toBe(1);
    expect(result.entry).toMatchObject({ status: "live", claimOwner: "replacement-writer", claimEpoch: 2,
      structuredHost: { endpoint: "fixture:replacement", writerClaimEpoch: 2 } });
    expect(result.entry.structuredHost?.ended).toBeUndefined();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 20000);
