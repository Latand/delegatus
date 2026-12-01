import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";
import { FileRuntimeEventStore } from "@/lib/runtime/eventStore";
import { HandoffQueue, InMemoryHandoffQueueStore } from "@/lib/runtime/handoffQueue";
import { initializeRecipientInterruptionIndex, interruptionObligationDirectory, interruptionObligationStore } from "@/lib/runtime/interruptionObligations";
import { readCandidateHandoffWork } from "./candidateHandoffWork";
import { candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, isCandidateHandoffCensus, readCandidateHandoffRows, type CandidateHandoffRow } from "./candidateLiveHandoff";

test("handoff proves the same live registry rows moved beyond the predecessor's claim", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-handoff-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
    const upsert = db.query("INSERT OR REPLACE INTO registry_hot_rows VALUES ('entries', ?, ?)");
    const put = (key: string, claimEpoch: number, claimOwner: string, pid: number, pending = false) => upsert.run(key, JSON.stringify({
      claimEpoch, claimOwner, status: "live", pendingAction: pending ? "handoff" : null,
      structuredHost: { writerClaimEpoch: claimEpoch, process: identity(pid),
        ...(pending ? { releaseHandoffClaimEpoch: claimEpoch } : {}) },
    }));
    put("first", 3, "previous", 10);
    put("ended", 7, "previous", 11);
    const read = () => readCandidateHandoffRows(directory, true);
    const initial = candidateHandoffCensus(read(), row => row.pid === 10);
    expect(initial).toEqual({ first: { epoch: 3, claimOwner: "previous", process: identity(10), quiet: false } });
    put("joined", 1, "previous", 12, true);
    const census = candidateHandoffAtFence(initial, read(), process => process.pid === 10 || process.pid === 12 ? "alive" : "dead");
    expect(Object.keys(census).sort()).toEqual(["first", "joined"]);
    const owns = (owner: string) => owner === "successor";
    put("another", 2, "successor", 14);
    put("first", 3, "successor", 10);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 0 });
    put("first", 4, "successor", 10);
    put("joined", 2, "previous", 12);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 1 });
    put("joined", 2, "successor", 12);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 2 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

const identity = (pid: number) => ({ pid, startIdentity: "fixture-start", bootEpoch: "fixture-boot" });
const incumbent = "previous";
const successor = "successor";
const owns = (owner: string, process: ProcessIdentity) => owner === successor && process.pid < 200;
const host = (pid: number, claimEpoch = 3) => ({
  claimEpoch, claimOwner: incumbent as string | null, status: "idle" as const, pendingAction: null,
  structuredHost: {
    kind: "codex-app-server" as const, endpoint: "stdio:fixture", process: identity(pid),
    writerClaimEpoch: claimEpoch, activeTurnRef: null as string | null, pendingAttention: [] as string[],
    activeFlags: [] as string[], eventCursor: 0, protocolVersion: null,
  },
});

test("the deployment census completes with five adoptions and five settled incumbents", () => {
  const before = new Map(Array.from({ length: 10 }, (_, index) => [`codex:fixture-${index}`, host(100 + index)]));
  const initial = candidateHandoffCensus(before, () => true);
  const atFence: ReturnType<typeof readCandidateHandoffRows> = new Map(before);
  for (let index = 0; index < 3; index++) {
    const row = host(200 + index);
    atFence.set(`codex:stale-${index}`, {
      ...row, claimOwner: null, pendingAction: "handoff", structuredHost: { ...row.structuredHost, releaseHandoffClaimEpoch: row.claimEpoch },
    });
  }
  const atFenceStatus = (process: ProcessIdentity) => process.pid < 200 ? "alive" : "dead";
  const census = candidateHandoffAtFence(initial, atFence, atFenceStatus);
  const after = new Map<string, CandidateHandoffRow>([...before].map(([key, row], index) => [key, index < 5
    ? { ...row, claimOwner: successor, claimEpoch: 4, structuredHost: { ...row.structuredHost, writerClaimEpoch: 4 } }
    : index < 7 ? { ...row, claimOwner: null }
    : { ...row, claimOwner: null, status: "dead", structuredHost: null, hostExitProcess: row.structuredHost.process }]));
  const result = candidateHandoffAdopted(census, after, owns, {
    processStatus: process => process.pid >= 107 ? "dead" : "alive",
    withoutOutstandingWork: rows => new Set(rows.keys()),
  });
  expect(result).toEqual({ total: 10, completed: 10 });
});

test.each([
  ["a running turn", "dead", false, "turn-1", true],
  ["a queued delivery on a released writer", "alive", true, null, false],
  ["unverified process disposition", "unverified", false, null, true],
  ["unverified work on a released writer", "alive", true, null, undefined],
] as const)("the gate still fails with %s", (_reason, disposition, released, turn, work) => {
  const row = host(100);
  const key = "codex:fixture";
  const before = new Map([[key, row]]);
  const census = candidateHandoffAtFence(candidateHandoffCensus(before, () => true), before, () => "alive");
  const after = new Map([[key, { ...row, claimOwner: released ? null : incumbent,
    structuredHost: { ...row.structuredHost, activeTurnRef: turn } }]]);
  expect(candidateHandoffAdopted(census, after, owns, {
    processStatus: (): ProcessIdentityStatus => disposition,
    withoutOutstandingWork: rows => work ? new Set(rows.keys()) : new Set(),
  })).toEqual({ total: 1, completed: 0 });
});

const fenceStartedAt = "2026-01-02T00:00:00.000Z";
test("the fence adds a fresh release while excluding historic markers and a foreign writer", () => {
  const started = host(100);
  const before = candidateHandoffCensus(new Map([["initial", started]]), () => true);
  const marked = (pid: number, updatedAt: string): CandidateHandoffRow => ({
    ...host(pid), claimOwner: null, pendingAction: "handoff", updatedAt,
    structuredHost: { ...host(pid).structuredHost, releaseHandoffClaimEpoch: 3 },
  });
  const rows = new Map<string, CandidateHandoffRow>([
    ["fresh", marked(101, fenceStartedAt)],
    ["historic-live", marked(102, "2026-01-01T00:00:00.000Z")],
    ["already-dead", marked(103, fenceStartedAt)],
    ["foreign", { ...host(104), claimOwner: "unrelated" }],
  ]);
  const census = candidateHandoffAtFence(before, rows, process => process.pid === 103 ? "dead" : "alive",
    owner => owner === incumbent, fenceStartedAt);
  expect(Object.keys(census).sort()).toEqual(["fresh", "initial"]);
  expect(isCandidateHandoffCensus(JSON.parse(JSON.stringify(census)))).toBe(true);
  expect(isCandidateHandoffCensus({ fresh: 3 })).toBe(true);
  expect(isCandidateHandoffCensus({ fresh: { epoch: 3, process: { pid: 101 } } })).toBe(false);
});

test("settlement cannot use an exit or release from a different process or writer epoch", () => {
  const row = host(100);
  const before = new Map([["host", row]]);
  const census = candidateHandoffCensus(before, () => true);
  const settled = { ...row, claimOwner: null };
  const evidence = {
    processStatus: () => "dead" as const,
    withoutOutstandingWork: (rows: ReadonlyMap<string, CandidateHandoffRow>) => new Set(rows.keys()),
  };
  expect(candidateHandoffAdopted(census, new Map([["host", settled]]), owns, evidence).completed).toBe(1);
  for (const replacement of [
    { ...settled, claimEpoch: 4 },
    { ...settled, structuredHost: { ...settled.structuredHost, writerClaimEpoch: 4 } },
    { ...settled, structuredHost: { ...settled.structuredHost, process: { ...identity(100), bootEpoch: "new-boot" } } },
    { ...settled, structuredHost: { ...settled.structuredHost, pendingAttention: ["permission-1"] } },
    { ...settled, pendingAction: "resume" as const },
  ]) {
    expect(candidateHandoffAdopted(census, new Map([["host", replacement]]), owns, evidence).completed).toBe(0);
  }
  expect(candidateHandoffAdopted({ host: 3 }, new Map([["host", settled]]), owns, evidence).completed).toBe(0);
});

test("an exact process that exits inside the fence can settle without a writer release or an exit receipt", async () => {
  const native = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe", stdout: "ignore", stderr: "inherit",
  });
  try {
    const process = captureProcessIdentity(native.pid);
    const row = { ...host(native.pid), structuredHost: { ...host(native.pid).structuredHost, process } };
    const rows = new Map([["host", row]]);
    expect(processIdentityStatus(process)).toBe("alive");
    const initial = candidateHandoffCensus(rows, process => processIdentityStatus(process) === "alive");
    const evidence = {
      processStatus: processIdentityStatus,
      withoutOutstandingWork: (rows: ReadonlyMap<string, CandidateHandoffRow>) => new Set(rows.keys()),
    };
    expect(candidateHandoffAdopted(initial, rows, owns, evidence)).toEqual({ total: 1, completed: 0 });
    native.stdin.end();
    expect(await native.exited).toBe(0);
    const fenced = candidateHandoffAtFence(initial, rows, processIdentityStatus);
    expect(candidateHandoffAdopted(fenced, rows, owns, evidence)).toEqual({ total: 1, completed: 1 });
  } finally {
    if (native.exitCode === null) native.stdin.end();
    await native.exited;
  }
});

test.each(["off", "sqlite"] as const)("the %s registry gate checks persisted queue and recovery work after exact writer release", async mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-work-"));
  const filename = path.join(directory, "agent-registry.json");
  const key = { engine: "codex" as const, sessionId: "fixture-host" };
  const hostKey = `${key.engine}:${key.sessionId}`;
  const conversationId = "conversation_fixture";
  const alias = "conversation_fixture_alias";
  const artifactPath = path.join(directory, "fixture-host.jsonl");
  const sqlite = mode === "sqlite";
  fs.writeFileSync(filename, JSON.stringify({
    version: 2, entries: {}, receipts: {},
    conversations: {
      [conversationId]: {
        id: conversationId, engine: key.engine, generations: [{ id: key.sessionId, path: artifactPath, accountId: null }],
        turn: { state: "terminal", source: "lifecycle", terminalAt: fenceStartedAt },
      },
    },
    conversationAliases: { [alias]: conversationId },
  }));
  const registry = new AgentRegistry(filename, () => true, undefined, { sqliteMode: mode });
  try {
    registry.upsert({ ...host(100), key, artifactPath, cwd: "", accountId: null, host: null });
    const census = candidateHandoffCensus(readCandidateHandoffRows(directory, sqlite), () => true);
    expect(Object.keys(census)).toEqual([hostKey]);
    expect(registry.releaseStructuredHostClaim(key, incumbent, 3)).toBe(true);
    const report = (disposition: ProcessIdentityStatus = "alive") => candidateHandoffAdopted(census, readCandidateHandoffRows(directory, sqlite, [hostKey]), owns, {
      processStatus: () => disposition,
      withoutOutstandingWork: rows => readCandidateHandoffWork(directory, sqlite, rows),
    });
    const cutDirectory = interruptionObligationDirectory(filename);
    expect(() => report()).toThrow("recipient interruption evidence is unavailable");
    await initializeRecipientInterruptionIndex(cutDirectory);
    expect(report()).toEqual({ total: 1, completed: 1 });

    const ledger = new FileRuntimeEventStore(path.join(directory, "structured-host-events"));
    ledger.append(key.sessionId, { kind: "turn-started", seq: 1, turnId: "fixture-turn" });
    expect(report()).toEqual({ total: 1, completed: 0 });
    ledger.append(key.sessionId, { kind: "turn-ended", seq: 2, turnId: "fixture-turn", status: "completed" });
    expect(report()).toEqual({ total: 1, completed: 1 });
    const delivery = registry.holdDelivery(conversationId, "fixture delivery", null, "text", [], null, { operationId: "fixture-delivery" });
    expect(report()).toEqual({ total: 1, completed: 0 });
    registry.recordDeliveryOutcome(delivery.id, "delivered");
    expect(report()).toEqual({ total: 1, completed: 1 });

    const queueStore = new InMemoryHandoffQueueStore();
    const queue = new HandoffQueue(queueStore, () => fenceStartedAt);
    queue.enqueue([{
      operationId: "fixture-handoff", conversationId: alias, engine: key.engine, engineSessionId: "older-generation",
      kind: "root", parentConversationId: null, hostGeneration: incumbent, accountId: null, turnState: "idle",
      pendingDeliveries: [{ deliveryId: "queued", clientMessageId: null, seq: 1 }],
    }]);
    const queueDb = new Database(path.join(directory, "handoff-queue.sqlite"));
    try {
      queueDb.exec("CREATE TABLE handoff_rows (operation_id TEXT PRIMARY KEY, value_json TEXT)");
      const save = () => queueDb.query("INSERT OR REPLACE INTO handoff_rows VALUES (?, ?)").run(
        "fixture-handoff", JSON.stringify(queueStore.load()[0]),
      );
      save();
      expect(report()).toEqual({ total: 1, completed: 0 });
      expect(queue.claim("fixture-handoff", { fromGeneration: incumbent, toGeneration: successor }).ok).toBe(true);
      expect(queue.acknowledgeReplay("fixture-handoff", successor, ["queued"])).toBe(true);
      save();
      expect(report()).toEqual({ total: 1, completed: 1 });
    } finally { queueDb.close(); }

    const interruptions = interruptionObligationStore(cutDirectory);
    const { obligation } = interruptions.record({
      conversationId, engine: "codex", hostKey, path: artifactPath, owner: null, claimEpoch: 3, turnRef: null,
      boundary: "fixture-boundary", reason: "viewer-release", recordedAt: fenceStartedAt,
      checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null,
    });
    expect(report()).toEqual({ total: 1, completed: 0 });
    interruptions.update(obligation.id, { state: "discharged", resolvedAt: fenceStartedAt, resolution: "settled in fixture" });
    expect(report()).toEqual({ total: 1, completed: 1 });
    expect(registry.terminateStructuredHost(key, identity(100))).toBe(true);
    expect(report()).toEqual({ total: 1, completed: 0 });
    expect(report("dead")).toEqual({ total: 1, completed: 1 });
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
