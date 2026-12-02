import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, structuredClaimIdentity } from "@/lib/agent/registry";
import { acknowledgeAgentProjection, entryRevision, subjectId } from "@/lib/agentState/store";
import { evaluateAgentState, fact, type AgentFacts, type AgentProjection } from "@/lib/agentState/model";
import { currentClaudeRecords } from "@/lib/agentState/testFixture";
import { fileSignature } from "@/lib/agentState/transcript";
import { AgentStateService } from "@/lib/agentState/service";
import { publishAgentProjection } from "@/lib/agentState/publication";
import { SqliteHandoffQueueStore } from "@/lib/runtime/handoffQueueStore";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RuntimeSessionFenceError, runtimeEngineForHostKind, type RuntimeWriterStatus } from "@/lib/runtime/contracts";
import { type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";
import type { HostState, RuntimeEvent } from "@/lib/runtime/engineHost";
import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import { FileRuntimeEventStore } from "@/lib/runtime/eventStore";
import { initializeRecipientInterruptionIndex, interruptionObligationDirectory, interruptionObligationStore } from "@/lib/runtime/interruptionObligations";
import { AntigravityDeliveryIndex } from "@/lib/runtime/antigravityAcpHost";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { observeCodexSubagentTranscripts } from "@/lib/runtime/codexSubagentDetection";
import { DeliveryProgressStore } from "@/lib/runtime/deliveryProgress";
import { readHostExit, reclaimHostExit, recordHostExit, recordHostStop } from "@/lib/runtime/hostExit";
import { importLegacyLifecycleJournal, queryLifecycleEvents } from "@/lib/lifecycle/journal";
import type { FileEntry } from "@/lib/types";
import { SessionHostMetadata } from "./journalSessionMetadata";
import { RuntimeJournal } from "./journal";
import { readCandidateHandoffWork, prepareReleaseAttestation } from "./candidateHandoffWork";
import { candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, handoffSettlementVeto, isCandidateHandoffCensus, mayBeIncumbentClaim, readCandidateHandoffRows, type CandidateHandoffCensus, type CandidateHandoffRow } from "./candidateLiveHandoff";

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
    activeFlags: ["structured-image-v1", "native-queue"], eventCursor: 0, protocolVersion: null,
  },
});

// The baseline observation predates any work a case adds to the registry or ledger.
function storeQuietObservation(registry: AgentRegistry, key: RuntimeWriterStatus["sessionKey"], conversationId: string, records: readonly unknown[] = []) {
  const entry = registry.hostEntry(key)!;
  const artifact = entry.artifactPath!;
  writeTranscript(artifact, records);
  const size = fs.statSync(artifact).size;
  const signature = fileSignature(fs.statSync(artifact, { bigint: true }));
  const subject = subjectId(entry);
  const at = Date.parse(fenceStartedAt);
  const evidence = { source: "native-transcript" as const, subjectRevision: entryRevision(entry), observedAt: at, ref: signature };
  const transcript = fact({ artifact: createHash("sha256").update(artifact).digest("hex").slice(0, 24), signature,
    size, bytesRead: size, coveredFrom: 0, mtimeMs: at }, evidence);
  const facts: AgentFacts = {
    subject, transcript, engine: key.engine, revision: entryRevision(entry),
    process: fact({ status: "alive", identity: entry.structuredHost!.process! }, { ...evidence, source: "proc" }),
    owner: fact("held", { ...evidence, source: "host-memory" }),
    turn: fact({ state: "absent", nativeId: null, localRef: null, opening: null, closing: null, at: null, tools: 0 }, evidence),
    activity: fact({ tools: 0, flags: [], providerRetry: false }, evidence), attention: fact([], evidence),
    obligations: fact([], { ...evidence, source: "operation-ledger", ref: key.engine === "claude" ? `background-ledger:${signature}` : "obligations" }),
  };
  const observation: AgentProjection = { version: 1, subject, entryKey: `${key.engine}:${key.sessionId}`, conversationId,
    nativeTurnQuiet: true, observedEventCursor: 0, facts, verdict: evaluateAgentState(facts, at), revision: 0, pendingPublication: false, divergence: null, rssBytes: null };
  registry.agentStateWrite((file, _metrics, antigravity) => {
    if (key.engine === "antigravity") antigravity.set(subject, observation);
    else file.agentStates[subject] = observation;
  });
}

function liveState(sessionKey: string, pid: number, eventCursor = 0): HostState {
  return { sessionKey, pid, eventCursor, processStartIdentity: identity(pid).startIdentity, endpoint: "stdio:fixture",
    status: "idle", protocolVersion: null, activeTurnRef: null, activeFlags: [], pendingAttention: [],
    agentStateAttention: { pending: [], unverified: false }, account: null };
}

test.each(["off", "sqlite"] as const)("the %s deployment gate counts five adoptions and five settled incumbents", async mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-incident-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqlite = mode === "sqlite";
  const subjects = Array.from({ length: 13 }, (_, index) => {
    const sessionId = `fixture-${index}`;
    return { key: { engine: "codex" as const, sessionId }, pid: 100 + index,
      conversationId: `conversation_fixture_${index}` as const, artifactPath: path.join(directory, `${sessionId}.jsonl`) };
  });
  fs.writeFileSync(filename, JSON.stringify({ version: 2, entries: {}, receipts: {},
    conversations: Object.fromEntries(subjects.map(({ conversationId, key, artifactPath }) => [conversationId, {
      id: conversationId, engine: key.engine, generations: [{ id: key.sessionId, path: artifactPath, accountId: null }],
      turn: { state: "terminal", source: "lifecycle", terminalAt: fenceStartedAt },
    }])),
  }));
  const registry = new AgentRegistry(filename, () => true, undefined, { sqliteMode: mode });
  const journal = new RuntimeJournal(path.join(directory, "runtime-events.sqlite"), { structuredHosts: true, now: () => Date.parse(fenceStartedAt) });
  try {
    await initializeRecipientInterruptionIndex(interruptionObligationDirectory(filename));
    for (const { key, pid, conversationId, artifactPath } of subjects) {
      registry.upsert({ ...host(pid), key, artifactPath, cwd: "", accountId: null, host: null });
      storeQuietObservation(registry, key, conversationId);
      if (pid >= 110) expect(registry.markStructuredHostHandoff(key, identity(pid))).toBe(true);
      else publishSession(journal, conversationId, key.sessionId);
    }
    const initial = candidateHandoffCensus(readCandidateHandoffRows(directory, sqlite), process => process.pid < 110);
    const census = candidateHandoffAtFence(initial, readCandidateHandoffRows(directory, sqlite, { include: Object.keys(initial) }),
      process => process.pid < 110 ? "alive" : "dead");
    for (const { key, pid, artifactPath } of subjects.slice(0, 10)) {
      if (pid < 105) registry.upsert({ ...host(pid, 4), key, artifactPath, cwd: "", accountId: null, host: null, claimOwner: successor });
      else expect(registry.releaseStructuredHostClaim(key, incumbent, 3,
        prepareReleaseAttestation(registry, key, () => liveState(key.sessionId, pid), path.join(directory, "runtime-events.sqlite")))).toBe(true);
    }
    const report = () => candidateHandoffAdopted(census, readCandidateHandoffRows(directory, sqlite, Object.keys(census)), owns, {
      veto: handoffSettlementVeto(path.join(directory, "veto"), fenceStartedAt),
      processStatus: process => process.pid >= 107 ? "dead" : "alive",
      withoutOutstandingWork: rows => readCandidateHandoffWork(directory, sqlite, rows),
    });
    expect(report()).toEqual({ total: 10, completed: 10 });
    const delivery = registry.holdDelivery(subjects[5]!.conversationId, "queued", null, "text", [], null, { operationId: "held" });
    expect(report()).toEqual({ total: 10, completed: 9 });
    registry.recordDeliveryOutcome(delivery.id, "delivered");
    expect(report()).toEqual({ total: 10, completed: 9 });
  } finally { registry.close(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

const fenceStartedAt = "2026-01-02T00:00:00.000Z";
test("the fence probes older markers and excludes proven death and foreign custody", () => {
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
    owner => owner === incumbent);
  expect(Object.keys(census).sort()).toEqual(["fresh", "historic-live", "initial"]);
  expect(() => candidateHandoffAtFence(before, rows, process => process.pid === 102 ? "unverified" : "alive",
    owner => owner === incumbent)).toThrow("could not be verified");
  const legacy = new Map([["host", { ...host(105), claimOwner: null }]]);
  const ambiguous = candidateHandoffAtFence({}, legacy, () => "alive");
  expect(candidateHandoffAdopted(ambiguous, legacy, owns, {
    veto: { has: () => false, record: () => {} }, processStatus: () => "alive", withoutOutstandingWork: rows => new Set(rows.keys()),
  })).toEqual({ total: 1, completed: 0 });
  expect(isCandidateHandoffCensus(JSON.parse(JSON.stringify(census)))).toBe(true);
  expect(isCandidateHandoffCensus({ fresh: 3 })).toBe(true);
  const legacyHost = { epoch: 3, process: identity(101), claimOwner: incumbent, quiet: true };
  expect(isCandidateHandoffCensus({ fresh: legacyHost })).toBe(true);
  expect(isCandidateHandoffCensus({ fresh: { ...legacyHost, eventCursor: -1 } })).toBe(false);
  expect(isCandidateHandoffCensus({ fresh: { ...legacyHost, eventCursor: 2, activeTurn: { id: "open", cursor: 3 } } })).toBe(false);
  expect(isCandidateHandoffCensus({ fresh: { ...legacyHost, eventCursor: 2, turns: [{ id: "open", cursor: 3 }] } })).toBe(false);
  expect(isCandidateHandoffCensus({ fresh: { ...legacyHost, attention: [{ id: "question", cursor: 0 }] } })).toBe(false);
  expect(isCandidateHandoffCensus({ fresh: { ...legacyHost, eventCursor: 1, activityCursor: 2 } })).toBe(false);
  expect(isCandidateHandoffCensus({ fresh: { epoch: 3, process: { pid: 101 } } })).toBe(false);
});

function publishSession(journal: RuntimeJournal, conversationId: string, sessionId: string, fields: Record<string, unknown> = {}, eventKey?: string) {
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status",
    ...(eventKey && { producer: { kind: "codex-app-server", eventKey } }), payload: {
    conversationId, sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    activeTurnId: null, writerClaim: incumbent, attentionIds: [], capabilities: { nativeQueue: true }, ...fields,
  } });
}

test.each(["off", "sqlite"] as const)("the %s census retains terminal streams and a late detached listener", mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-census-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), () => true, undefined, { sqliteMode: mode });
  const read = () => readCandidateHandoffRows(directory, mode === "sqlite");
  const key = { engine: "codex" as const, sessionId: "late-listener" };
  const hostKey = "codex:late-listener";
  try {
    const initial = candidateHandoffCensus(read(), () => true);
    const row = host(100);
    registry.upsert({ ...row, key, status: "dead", structuredHost: { ...row.structuredHost, activeTurnRef: "active-turn" },
      host: null, cwd: "", accountId: null, artifactPath: path.join(directory, "late.jsonl") });
    expect(Object.keys(candidateHandoffCensus(read(), () => true))).toEqual([hostKey]);
    expect(registry.releaseStructuredHostClaim(key, incumbent, 3)).toBe(true);
    const census = candidateHandoffAtFence(initial, read(), () => "alive", owner => owner === incumbent);
    expect(census[hostKey]).toMatchObject({ claimOwner: incumbent, epoch: 3, process: identity(100) });
    expect(candidateHandoffAtFence(initial, read(), () => "alive", owner => owner === successor)).toEqual({});
    expect(candidateHandoffAdopted(census, read(), owns, {
      veto: handoffSettlementVeto(path.join(directory, "veto"), fenceStartedAt), processStatus: () => "alive", withoutOutstandingWork: rows => new Set(rows.keys()),
    })).toEqual({ total: 1, completed: 0 });
    registry.upsert({ ...registry.readOnlySnapshot().entries[hostKey]!, status: "live", claimOwner: successor, claimEpoch: 4,
      structuredHost: { ...row.structuredHost, writerClaimEpoch: 4, activeTurnRef: "active-turn" } });
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 1, completed: 1 });
  } finally { registry.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

function handoffFixture(mode: "off" | "sqlite", fields: Partial<NonNullable<CandidateHandoffRow["structuredHost"]>> = {}, owner = incumbent, ownerAlive = () => true, sessionId = "fixture-host") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-work-"));
  const filename = path.join(directory, "agent-registry.json");
  const key: RuntimeWriterStatus["sessionKey"] = { engine: runtimeEngineForHostKind(fields.kind) ?? "codex", sessionId };
  const hostKey = `${key.engine}:${key.sessionId}`;
  const conversationId = "conversation_fixture";
  const alias = "conversation_fixture_alias";
  const artifactPath = key.engine === "antigravity"
    ? path.join(directory, "sessions", sessionId, "events.jsonl")
    : path.join(directory, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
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
  const registry = new AgentRegistry(filename, ownerAlive, undefined, { sqliteMode: mode });
  const openJournal = () => new RuntimeJournal(path.join(directory, "runtime-events.sqlite"), { structuredHosts: true, now: () => Date.parse(fenceStartedAt) });
  const journal = openJournal();
  const row = host(100);
  registry.upsert({ ...row, key, claimOwner: owner, artifactPath, cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost, ...fields } });
  storeQuietObservation(registry, key, conversationId);
  const rows = () => readCandidateHandoffRows(directory, sqlite);
  const initial = candidateHandoffCensus(rows(), () => true);
  const fence = (disposition: ProcessIdentityStatus = "alive") => candidateHandoffAtFence(initial,
    readCandidateHandoffRows(directory, sqlite, { include: Object.keys(initial) }), () => disposition);
  const census = JSON.parse(JSON.stringify(fence())) as unknown;
  if (!isCandidateHandoffCensus(census)) throw new Error("unreadable handoff fixture census");
  const report = (disposition: ProcessIdentityStatus = "alive", expected: CandidateHandoffCensus = census) => candidateHandoffAdopted(
    expected, readCandidateHandoffRows(directory, sqlite, [hostKey]), owns, {
      veto: handoffSettlementVeto(path.join(directory, "veto"), fenceStartedAt), processStatus: () => disposition,
      withoutOutstandingWork: rows => readCandidateHandoffWork(directory, sqlite, rows),
    });
  const cutDirectory = interruptionObligationDirectory(filename);
  return {
    registry, key, hostKey, artifactPath, conversationId, alias, directory, cutDirectory, fence, report,
    journal,
    ledger: new FileRuntimeEventStore(path.join(directory, "structured-host-events")),
    adopt() {
      const released = registry.hostEntry(key)!;
      registry.upsert({ ...released, claimOwner: successor, claimEpoch: 4,
        structuredHost: { ...released.structuredHost!, writerClaimEpoch: 4 } });
    },
    release: (state: Partial<HostState> = {}) => {
      const live = { ...liveState(key.sessionId, 100, fields.eventCursor), ...state };
      expect(registry.releaseStructuredHostClaim(key, owner, 3,
        prepareReleaseAttestation(registry, key, () => live, path.join(directory, "runtime-events.sqlite")))).toBe(true);
      return registry.hostEntry(key)!.structuredHost!.releasedWriter!.settlement;
    },
    close() {
      journal.close();
      registry.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  } as const;
}

test.each(["off", "sqlite"] as const)("the %s fence probes a marked unhosted checkpoint by its exit identity", mode => {
  const f = handoffFixture(mode, { activeTurnRef: "open-turn" });
  try {
    const native = identity(100);
    expect(f.registry.markStructuredHostHandoff(f.key, native)).toBe(true);
    const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
    expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, process: null, exitProcess: native }, "unhosted", incumbent, 3, true)).toBeTruthy();
    const rows = readCandidateHandoffRows(f.directory, mode === "sqlite");
    const capture = (status: ProcessIdentityStatus) => candidateHandoffAtFence({}, rows, observed => {
      expect(observed).toEqual(native);
      return status;
    });
    const live = capture("alive");
    expect(live[f.hostKey]).toMatchObject({ process: native, quiet: false });
    expect(f.report("alive", live)).toEqual({ total: 1, completed: 0 });
    expect(() => capture("unverified")).toThrow("could not be verified");
    expect(capture("dead")).toEqual({});
  } finally { f.close(); }
});

test("a legacy incumbent claim retains its running native host at the fence", () => {
  const owner = identity(80);
  const row = host(100);
  const censusFor = (claim: Partial<ProcessIdentity>) => {
    const claimOwner = `structured-host:${JSON.stringify(claim)}`;
    return candidateHandoffAtFence({}, new Map([["native", { ...row, claimOwner,
      structuredHost: { ...row.structuredHost, activeTurnRef: "open-turn" } }]]), process => {
      expect(process).toEqual(identity(100));
      return "alive";
    }, encoded => mayBeIncumbentClaim(structuredClaimIdentity(encoded), owner));
  };
  expect(censusFor({ pid: owner.pid, startIdentity: owner.startIdentity }).native).toMatchObject({ quiet: false });
  expect(censusFor({ ...owner, pid: 81 })).toEqual({});
  expect(censusFor({ ...owner, startIdentity: "other-start" })).toEqual({});
  expect(censusFor({ ...owner, bootEpoch: "other-boot" })).toEqual({});
});

test("the second SQLite census refreshes its own cold rows alongside new live hosts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-cold-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec(`
      CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT);
      CREATE TABLE registry_cold_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT);
      CREATE VIEW registry_records AS SELECT * FROM registry_hot_rows UNION ALL SELECT * FROM registry_cold_rows;
    `);
    const before = candidateHandoffCensus(new Map([["captured", host(100)]]), () => true);
    const detached = host(100);
    const cold = { ...detached, claimOwner: null, status: "unhosted",
      structuredHost: { ...detached.structuredHost, process: null, exitProcess: identity(100), eventCursor: 12 } };
    const putCold = db.query("INSERT INTO registry_cold_rows VALUES ('entries', ?, ?)");
    putCold.run("captured", JSON.stringify(cold));
    putCold.run("unrelated", JSON.stringify(cold));
    db.query("INSERT INTO registry_hot_rows VALUES ('entries', ?, ?)").run("joined", JSON.stringify(host(101)));
    const rows = readCandidateHandoffRows(directory, true, { include: Object.keys(before) });
    expect([...rows.keys()].sort()).toEqual(["captured", "joined"]);
    const after = candidateHandoffAtFence(before, rows, () => "alive");
    expect(after.captured).toMatchObject({ eventCursor: 12 });
    expect(after.joined).toMatchObject({ process: identity(101) });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

function publishNative(f: ReturnType<typeof handoffFixture>, event: RuntimeEvent, key = f.key) {
  f.ledger.append(key.sessionId, event);
  const projection = projectEngineHostEvent(f.conversationId, `${key.engine}:${key.sessionId}`, event);
  if (projection) f.journal.append(projection);
}

const observedOwner = `structured-host:${JSON.stringify(identity(101))}`;

function observationClient(f: ReturnType<typeof handoffFixture>, refuse: boolean) {
  return {
    readSession: async request => f.journal.readSession(request),
    filesRevision: async () => f.journal.filesRevision(),
    append: async event => {
      if (refuse && event.expectedSessionRevision !== undefined) {
        publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
      }
      return f.journal.append(event);
    },
  } as RuntimeHostClient;
}

function writeTranscript(filename: string, records: readonly unknown[], append = false) {
  fs.writeFileSync(filename, records.map(row => JSON.stringify(row) + "\n").join(""), { flag: append ? "a" : "w" });
  fs.utimesSync(filename, new Date(fenceStartedAt), new Date(fenceStartedAt));
}

function idleObserver(f: ReturnType<typeof handoffFixture>, cursor: number, refuse = false) {
  const client = observationClient(f, refuse);
  return new AgentStateService({ registry: f.registry, now: () => Date.parse(fenceStartedAt), owns: () => true,
    process: () => "alive", memory: () => ({ activeTurnRef: null, pendingAttention: [], eventCursor: cursor }),
    release: "fixture", publish: (row, current) => publishAgentProjection(f.registry, client, row, current) });
}

function codexBoundary(type: "task_started" | "task_complete", turnId: string, timestamp?: string) {
  return { type: "event_msg", timestamp, payload: { type, turn_id: turnId } };
}

test.each(["off", "sqlite"] as const)("the %s writer cannot attest a native turn by ending a different memory turn", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1, true);
  service.ports.memory = () => ({ activeTurnRef: "memory-turn", pendingAttention: [], eventCursor: 1 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, turnId: "memory-turn", status: "completed" });
    writeTranscript(f.artifactPath, [codexBoundary("task_started", "native-turn", fenceStartedAt)]);
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    await expect(observe()).rejects.toBeInstanceOf(RuntimeSessionFenceError);
    expect(f.release({ activeTurnRef: "memory-turn" })).toBeNull();
    publishNative(f, { kind: "turn-ended", seq: 2, turnId: "memory-turn", status: "completed" });
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    writeTranscript(f.artifactPath, [codexBoundary("task_started", "memory-turn", fenceStartedAt),
      codexBoundary("task_complete", "memory-turn", fenceStartedAt)]);
    service.ports.memory = () => null;
    await observe();
    expect(f.report().completed).toBe(0);
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s writer retains its open turn when it refuses a terminal repair", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1);
  const turnId = "held-turn";
  service.ports.memory = () => ({ activeTurnRef: turnId, pendingAttention: [], eventCursor: 1 });
  let refused = false;
  service.ports.settleMemory = (_entry, _conversation, turn) => {
    refused = turn.at === null;
    return false;
  };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, turnId, status: "completed" });
    writeTranscript(f.artifactPath, [codexBoundary("task_started", turnId, fenceStartedAt), codexBoundary("task_complete", turnId)]);
    await service.reconcile(f.registry.hostEntry(f.key)!);
    expect(refused).toBe(true);
    expect(f.release({ activeTurnRef: turnId })).toBeNull();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    publishNative(f, { kind: "turn-ended", seq: 2, turnId, status: "completed" });
    expect(f.report().completed).toBe(0);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s writer's pending question survives a released-owner refresh", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1, true);
  service.ports.memory = () => ({ activeTurnRef: null, pendingAttention: ["held-question"], eventCursor: 1 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    const resolution = { kind: "attention-resolved", resolution: "server-resolved", id: "held-question", seq: 1 } as const;
    f.ledger.append(f.key.sessionId, resolution);
    writeTranscript(f.artifactPath, [codexBoundary("task_started", "closed-turn", fenceStartedAt),
      codexBoundary("task_complete", "closed-turn", fenceStartedAt)]);
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    await expect(observe()).rejects.toBeInstanceOf(RuntimeSessionFenceError);
    expect(f.release({ agentStateAttention: { pending: ["held-question"], unverified: false } })).toBeNull();
    service.ports.memory = () => null;
    expect(await observe()).toMatchObject({ facts: { attention: { value: [] } } });
    f.ledger.append(f.key.sessionId, { ...resolution, id: "other-question", seq: 2 });
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.ledger.append(f.key.sessionId, { ...resolution, seq: 3 });
    expect(f.report().completed).toBe(0);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s writer's rescheduled wakeup survives replacement with the expired schedule", async mode => {
  const f = handoffFixture(mode, { kind: "claude-broker", eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1);
  const origin = Date.parse("2026-01-02T10:00:00Z");
  const minute = 60_000;
  let now = origin + 5 * minute;
  service.ports.now = () => now;
  const transcript = (deadlines: number[]) => {
    const { open, close } = currentClaudeRecords(deadlines.length);
    for (const [index, deadline] of deadlines.entries()) {
      open.find(row => row.uuid === `output-${index}`)!.toolUseResult = { scheduledFor: origin + deadline * minute };
    }
    return [...open, ...close].map(row => ({ ...row, timestamp: new Date(origin).toISOString() }));
  };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "claude-broker", writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, turnId: "foreground", status: "completed" });
    writeTranscript(f.artifactPath, transcript([10, 60]));
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    expect(await observe()).toMatchObject({ facts: { obligations: { determined: true, value: ["background:a scheduled wakeup"] } } });
    expect(f.release()).toBeNull();
    writeTranscript(f.artifactPath, transcript([10]));
    now = origin + 15 * minute;
    await observe();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release without an attestation requires a live successor", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    // Older writers release ownership without the settlement field.
    expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 3)).toBe(true);
    f.registry.agentStateWrite(file => { delete file.entries[f.hostKey]!.structuredHost!.releasedWriter!.settlement; });
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    expect(f.report("dead").completed).toBe(0);
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

for (const pending of ["delivery", "recovery", "unknown recovery"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s release keeps its verdict after ${pending} clears`, async mode => {
    const f = handoffFixture(mode);
    try {
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      if (pending !== "unknown recovery") await initializeRecipientInterruptionIndex(f.cutDirectory);
      const delivery = pending === "delivery" && f.registry.holdDelivery(f.conversationId, "queued", null, "text", [], null, { operationId: "held-delivery" });
      const obligation = pending === "recovery" && interruptionObligationStore(f.cutDirectory).record({
        conversationId: f.conversationId, engine: "codex", hostKey: f.hostKey, path: f.artifactPath, owner: null,
        claimEpoch: 3, turnRef: null, boundary: "fixture-boundary", reason: "viewer-release", recordedAt: fenceStartedAt,
        checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null,
      }).obligation;
      expect(f.release()).toBeNull();
      if (delivery) f.registry.recordDeliveryOutcome(delivery.id, "delivered");
      if (obligation) interruptionObligationStore(f.cutDirectory).update(obligation.id, {
        state: "discharged", resolvedAt: fenceStartedAt, resolution: "settled in fixture",
      });
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      expect(f.report()).toEqual({ total: 1, completed: 0 });
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s writer samples its live state again in the fenced release", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const state = liveState(f.key.sessionId, 100);
    let samples = 0;
    const evidence = prepareReleaseAttestation(f.registry, f.key, () => { samples++; return state; },
      path.join(f.directory, "runtime-events.sqlite"));
    expect(samples).toBe(1);
    state.pendingAttention.push("new-question");
    expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 4, evidence)).toBe(false);
    expect(samples).toBe(1);
    expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 3, evidence)).toBe(true);
    expect(samples).toBe(2);
    expect(f.registry.hostEntry(f.key)?.structuredHost?.releasedWriter?.settlement).toBeNull();
    state.pendingAttention.length = 0;
    expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 3, evidence)).toBe(false);
    expect(f.report()).toEqual({ completed: 0, total: 1 });
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate binds a quiet writer's attestation to its exact native evidence", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    expect(f.report()).toEqual({ completed: 1, total: 1 });
    // Keep the original inode alive while installing a quiet replacement.
    fs.renameSync(f.artifactPath, path.join(f.directory, "original.jsonl"));
    storeQuietObservation(f.registry, f.key, f.conversationId);
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release remembers journal admission between its final read and commit", async mode => {
  const f = handoffFixture(mode);
  const operationId = "release-reconfigure";
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const attest = prepareReleaseAttestation(f.registry, f.key, () => liveState(f.key.sessionId, 100),
      path.join(f.directory, "runtime-events.sqlite"));
    expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 3, (file, entry) => {
      const digest = attest(file, entry);
      f.journal.executeOperation({ kind: "reconfigure", conversationId: f.conversationId, sessionKey: f.key,
        operationId, idempotencyKey: operationId, model: "fixture-model", effort: "high", fast: false });
      return digest;
    })).toBe(true);
    expect(f.registry.hostEntry(f.key)!.structuredHost!.releasedWriter!.settlement).toMatch(/^[a-f0-9]{64}$/);
    expect(f.journal.snapshot().sessions[0]?.pendingReconfigure?.operationId).toBe(operationId);
    expect(f.journal.transitionOperation(operationId, "failed", { reason: "before dispatch" }).receipt.status).toBe("failed");
    expect(f.journal.snapshot().sessions[0]?.pendingReconfigure).toBeNull();
    f.journal.compact(0, 0);
    expect(f.journal.operationResult(operationId)).toBeNull();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

for (const outcome of ["delivered", "failed"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate remembers a reservation already ${outcome} at its first poll`, async mode => {
    const f = handoffFixture(mode);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
      const delivery = f.registry.holdDelivery(f.conversationId, "queued", null, "text", [], null, { operationId: "release-delivery" });
      f.registry.recordDeliveryOutcome(delivery.id, outcome, null, outcome === "failed" ? "unverified" : "delivered");
      expect(f.report()).toEqual({ completed: 0, total: 1 });
      f.adopt();
      expect(f.report().completed).toBe(1);
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s release distinguishes a recipient's retry from another recipient's work", async mode => {
  const f = handoffFixture(mode);
  const operationId = "retry-at-release";
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.journal.executeOperation({ kind: "send", conversationId: f.conversationId, operationId,
      idempotencyKey: operationId, text: "fixture message", policy: "context-or-queue" });
    expect(f.journal.transitionOperation(operationId, "failed", { reason: "before dispatch" }).receipt.status).toBe("failed");
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    f.journal.executeOperation({ kind: "reconfigure", conversationId: "other-recipient", operationId: "other-operation",
      idempotencyKey: "other-operation", model: "fixture-model", effort: "high", fast: false });
    expect(f.report().completed).toBe(1);
    expect(f.journal.retryOperation(operationId).receipt.status).toBe("queued");
    expect(f.journal.transitionOperation(operationId, "failed", { reason: "before dispatch" }).receipt.status).toBe("failed");
    expect(f.report()).toEqual({ completed: 0, total: 1 });
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate retains a committed loss of process identity through a quiet refresh", async mode => {
  const f = handoffFixture(mode, {}, observedOwner);
  const service = idleObserver(f, 0);
  const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
  const stored = () => f.registry.agentStateRead(file => file.agentStates[subjectId(file.entries[f.hostKey]!)]);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    writeTranscript(f.artifactPath, [codexBoundary("task_started", "closed-turn", fenceStartedAt),
      codexBoundary("task_complete", "closed-turn", fenceStartedAt)]);
    await observe();
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: null, host: "unhosted" });
    service.ports.memory = () => null;
    service.ports.process = () => "unverified";
    await observe();
    expect(stored()).toMatchObject({ nativeTurnQuiet: true, facts: { process: { determined: false } } });
    service.ports.process = () => "alive";
    await observe();
    expect(stored()).toMatchObject({ pendingPublication: false, nativeTurnQuiet: true,
      facts: { process: { determined: true, value: { identity: identity(100) } } } });
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

function expectRevokedUntilAdoption(f: ReturnType<typeof handoffFixture>) {
  expect(f.report()).toEqual({ completed: 0, total: 1 });
  f.adopt();
  expect(f.report()).toEqual({ completed: 1, total: 1 });
}

for (const disposition of ["discharged", "withdrawn"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s release remembers a restart cut ${disposition} before polling`, async mode => {
    const f = handoffFixture(mode);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      const cuts = interruptionObligationStore(f.cutDirectory);
      const attest = prepareReleaseAttestation(f.registry, f.key, () => liveState(f.key.sessionId, 100),
        path.join(f.directory, "runtime-events.sqlite"));
      let cutId = "";
      expect(f.registry.releaseStructuredHostClaim(f.key, incumbent, 3, (file, entry) => {
        const digest = attest(file, entry);
        cutId = cuts.record({ conversationId: f.conversationId, engine: "codex", hostKey: f.hostKey,
          path: f.artifactPath, owner: null, claimEpoch: 3, turnRef: null, boundary: "restart-between-writes",
          reason: "viewer-restart", recordedAt: fenceStartedAt, checkpoint: { lastEventKind: null, lastEventAt: null },
          seat: null }).obligation.id;
        return digest;
      })).toBe(true);
      expect(f.registry.hostEntry(f.key)!.structuredHost!.releasedWriter!.settlement).toMatch(/^[a-f0-9]{64}$/);
      if (disposition === "withdrawn") expect(cuts.withdraw(cutId)).toBe(true);
      else expect(cuts.update(cutId, { state: "discharged", resolvedAt: fenceStartedAt })).toMatchObject({ state: "discharged" });
      expectRevokedUntilAdoption(f);
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s release remembers an unknown inventory observation after terminal refresh", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    const conversation = () => f.registry.readOnlySnapshot().conversations[f.conversationId]!;
    const generation = conversation().generations[0]!;
    for (const state of ["unknown", "terminal"] as const) {
      const observedAt = state === "unknown" ? "2099-01-01T00:00:00Z" : "2099-01-01T00:00:01Z";
      f.registry.reconcileConversations([{ engine: f.key.engine, path: f.artifactPath, accountId: null,
        launchProfile: generation.launchProfile, turn: { state, source: "lifecycle", terminalAt: state === "terminal" ? observedAt : null },
        observedAt }], { snapshot: false });
      expect(conversation().turn.state).toBe(state);
    }
    expectRevokedUntilAdoption(f);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release remembers journal recovery through ownerless idle projection", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    f.journal.append({ scope: { type: "session", id: f.conversationId }, kind: "turn.recovery-needed",
      payload: { conversationId: f.conversationId } });
    expect(f.journal.snapshot().sessions[0]?.turn).toBe("unknown");
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: null });
    expect(f.journal.snapshot().sessions[0]).toMatchObject({ turn: "idle", writerClaim: null });
    expectRevokedUntilAdoption(f);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release remembers identity loss on an earlier generation", async mode => {
  const f = handoffFixture(mode);
  const earlier = { engine: "codex" as const, sessionId: "earlier-generation" };
  const pathname = path.join(f.directory, "earlier-generation.jsonl");
  const service = idleObserver(f, 0);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    f.registry.agentStateWrite(file => {
      const generations = file.conversations[f.conversationId]!.generations;
      generations.unshift({ ...generations[0]!, id: earlier.sessionId, path: pathname, archivedAt: fenceStartedAt });
    });
    f.registry.upsert({ ...host(102), key: earlier, claimOwner: null, artifactPath: pathname, cwd: "", accountId: null, host: null });
    storeQuietObservation(f.registry, earlier, f.conversationId);
    writeTranscript(pathname, [codexBoundary("task_started", "earlier-turn", fenceStartedAt),
      codexBoundary("task_complete", "earlier-turn", fenceStartedAt)]);
    const observe = () => service.reconcile(f.registry.hostEntry(earlier)!);
    await observe();
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    service.ports.process = () => "unverified";
    expect(await observe()).toMatchObject({ facts: { process: { determined: false } } });
    service.ports.process = () => "alive";
    expect(await observe()).toMatchObject({ facts: { process: { determined: true, value: { identity: identity(102) } } } });
    expectRevokedUntilAdoption(f);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release stays revoked after a quiet publication is acknowledged", async mode => {
  const f = handoffFixture(mode, {}, observedOwner);
  const service = idleObserver(f, 0);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: null });
    writeTranscript(f.artifactPath, [codexBoundary("task_started", "published-turn", fenceStartedAt),
      codexBoundary("task_complete", "published-turn", fenceStartedAt)]);
    service.ports.publish = async () => true;
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    await observe();
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    service.ports.memory = () => null;
    service.ports.publish = async () => false;
    const pending = await observe();
    expect(pending).toMatchObject({ pendingPublication: true, nativeTurnQuiet: true });
    expect(acknowledgeAgentProjection(f.registry, pending!.subject, pending!.revision, Date.parse(fenceStartedAt))).toBe(true);
    expect(f.registry.agentStateRead(file => file.agentStates[pending!.subject]?.pendingPublication)).toBe(false);
    expectRevokedUntilAdoption(f);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s release remembers a handoff delivery removed before polling", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    const queue = new SqliteHandoffQueueStore(path.join(f.directory, "handoff-queue.sqlite"));
    try {
      queue.save([{ operationId: "later-handoff", conversationId: f.conversationId, engine: "codex",
        engineSessionId: f.key.sessionId, kind: "root", parentConversationId: null, hostGeneration: "previous",
        accountId: null, turnState: "idle", pendingDeliveries: [{ deliveryId: "later-delivery", clientMessageId: null, seq: 1 }],
        status: "pending", predecessorGeneration: null, successorGeneration: null, replayedDeliveryIds: [],
        interruptionOutcome: null, lastError: null, enqueuedAt: fenceStartedAt, updatedAt: fenceStartedAt }]);
      queue.save([]);
    } finally { queue.close(); }
    expectRevokedUntilAdoption(f);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("an aborted %s registry write preserves a quiet release", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    expect(() => f.registry.agentStateWrite(file => {
      file.conversations[f.conversationId]!.turn.state = "unknown";
      throw new Error("aborted inventory write");
    })).toThrow("aborted inventory write");
    expect(f.report()).toEqual({ completed: 1, total: 1 });
  } finally { f.close(); }
});

for (const write of [false, true]) {
  test.each(["off", "sqlite"] as const)(`the %s release tracks Claude native delivery (write=${write})`, async mode => {
    const sessionId = "00000000-0000-0000-0000-000000000011";
    const f = handoffFixture(mode, { kind: "claude-broker" }, incumbent, () => true, sessionId);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, sessionId, { sessionKey: f.key, hostKind: "claude-broker" });
      const ledger = new FileClaudeDeliveryLedger(path.join(f.directory, "claude-delivery-ledger"));
      expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
      if (!write) {
        expect(f.report()).toEqual({ completed: 1, total: 1 });
        return;
      }
      const input = { version: 1, sessionId, process: identity(100), intent: "may-have-written",
        writerId: "00000000-0000-0000-0000-000000000012", inputUuid: "00000000-0000-0000-0000-000000000013" } as const;
      await ledger.recordNativeIntent(sessionId, { id: "late-input", text: "fixture" }, "turn-started", input);
      await ledger.recordNativeNoWrite(sessionId, "late-input", input.inputUuid);
      expect(ledger.load(sessionId)[0]?.nativeNoWrite).toBe(true);
      expectRevokedUntilAdoption(f);
    } finally { f.close(); }
  });
}

for (const disposition of ["withdraw", "reclaim", "exit-and-reclaim"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s release remembers process receipt writes through ${disposition}`, async mode => {
    const f = handoffFixture(mode);
    const previous = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = f.directory;
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
      const processId = identity(100);
      expect(readHostExit(processId)?.stop).toBeNull();
      if (disposition === "exit-and-reclaim") {
        expect(recordHostExit(processId, 0, null)).toBe(true);
        expect(readHostExit(processId)?.exit?.code).toBe(0);
      } else {
        const withdraw = recordHostStop(processId, "SIGTERM", "refused-stop");
        expect(readHostExit(processId)?.stop?.signal).toBe("SIGTERM");
        withdraw!();
      }
      if (disposition !== "withdraw") reclaimHostExit(processId);
      expect(readHostExit(processId)).toMatchObject({ exit: null, stop: null });
      expectRevokedUntilAdoption(f);
    } finally {
      if (previous === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previous;
      f.close();
    }
  });
}

test.each(["off", "sqlite"] as const)("a deferred terminal progress commit revokes the %s release", async mode => {
  const f = handoffFixture(mode);
  const progress = new DeliveryProgressStore(path.join(f.directory, "delivery-progress.sqlite"), () => Date.parse(fenceStartedAt));
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    progress.note("late-progress", f.conversationId, { waitReason: "dispatching" });
    expect(progress.flush()).toBe(true);
    progress.settle("late-progress", "delivered", null);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    expect(progress.flush()).toBe(true);
    expectRevokedUntilAdoption(f);
  } finally { progress.close(); f.close(); }
});

test.each(["off", "sqlite"] as const)("an inventory scan of pre-release evidence revokes the %s release", async mode => {
  const f = handoffFixture(mode);
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = f.directory;
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    importLegacyLifecycleJournal();
    fs.writeFileSync(path.join(f.directory, "codex-subagent-observation.json"), JSON.stringify({ startedAt: fenceStartedAt }));
    const receipt = f.registry.beginSpawn("codex", f.directory, { allowSubagents: false });
    f.registry.agentStateWrite(file => {
      Object.assign(file.receipts[receipt.launchId]!, { key: f.key, artifactPath: f.artifactPath, state: "completed", createdAt: fenceStartedAt });
    });
    storeQuietObservation(f.registry, f.key, f.conversationId, [{ timestamp: fenceStartedAt, type: "response_item",
      payload: { type: "function_call", name: "spawn_agent", call_id: "preexisting-call" } }]);
    const stat = fs.statSync(f.artifactPath);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    observeCodexSubagentTranscripts(f.registry, [{ engine: "codex", path: f.artifactPath, size: stat.size, mtime: stat.mtimeMs / 1000 } as FileEntry]);
    expect(queryLifecycleEvents({ conversationId: f.conversationId }).events.map(event => event.type)).toContain("subagent_policy_violation");
    expectRevokedUntilAdoption(f);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    f.close();
  }
});

test.each(["off", "sqlite"] as const)("a metadata-only backfill revokes the %s release", async mode => {
  const f = handoffFixture(mode);
  const db = new Database(path.join(f.directory, "runtime-events.sqlite"));
  const migration = new SessionHostMetadata(db);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    migration.step();
    if (!migration.ready) migration.step();
    expect(migration.ready).toBe(true);
    db.exec("DELETE FROM journal_meta WHERE key IN ('session_host_metadata_ready', 'session_host_metadata_cursor')");
    const schema = db.query("PRAGMA schema_version").get();
    const prior = db.query("SELECT * FROM session_host_metadata WHERE id=?").get(f.conversationId);
    expect(prior).toBeTruthy();
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    migration.step();
    expect(db.query("SELECT * FROM session_host_metadata WHERE id=?").get(f.conversationId)).toEqual(prior);
    expect(db.query("PRAGMA schema_version").get()).toEqual(schema);
    expectRevokedUntilAdoption(f);
  } finally { migration.close(); db.close(); f.close(); }
});

for (const replay of [false, true]) {
  test.each(["off", "sqlite"] as const)(`the %s release tracks Antigravity acceptance (replay=${replay})`, async mode => {
    const f = handoffFixture(mode, { kind: "antigravity-acp", eventCursor: 1 });
    const index = AntigravityDeliveryIndex.open(f.directory)!;
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "antigravity-acp" });
      const deliveryId = "retained-delivery";
      const turnId = "completed-turn";
      f.ledger.append(f.key.sessionId, { kind: "item", seq: 1, phase: "completed", turnId,
        item: { type: "message" }, deliveryEcho: { operationId: deliveryId, at: fenceStartedAt } });
      const accepted = new Map([[deliveryId, { seq: 1, record: { state: "accepted", turnId, acceptedAt: fenceStartedAt } as const }]]);
      index.syncSession(f.key.sessionId, 1, accepted, 1);
      expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
      if (!replay) {
        expect(f.report()).toEqual({ completed: 1, total: 1 });
        return;
      }
      index.syncSession(f.key.sessionId, 1, accepted, 1);
      expectRevokedUntilAdoption(f);
    } finally { index.close(); f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("rolling back a progress update preserves the quiet %s release", async mode => {
  const f = handoffFixture(mode);
  const filename = path.join(f.directory, "delivery-progress.sqlite");
  const progress = new DeliveryProgressStore(filename, () => Date.parse(fenceStartedAt));
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    progress.note("settled-progress", f.conversationId, { waitReason: "queued" });
    progress.settle("settled-progress", "delivered", null);
    expect(progress.flush()).toBe(true);
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    const db = new Database(filename);
    try {
      db.exec("BEGIN IMMEDIATE");
      expect(db.query("DELETE FROM delivery_progress WHERE operation_id=?").run("settled-progress").changes).toBe(1);
      db.exec("ROLLBACK");
    } finally { db.close(); }
    expect(f.report()).toEqual({ completed: 1, total: 1 });
  } finally { progress.close(); f.close(); }
});

test.each(["off", "sqlite"] as const)("restoring a writer row cannot mint a second %s attestation at the same epoch", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const held = f.registry.hostEntry(f.key)!;
    expect(f.release()).toMatch(/^[a-f0-9]{64}$/);
    f.registry.upsert(held);
    storeQuietObservation(f.registry, f.key, f.conversationId);
    expect(f.registry.hostEntry(f.key)?.claimOwner).toBe(incumbent);
    expect(f.release()).toBeNull();
    expectRevokedUntilAdoption(f);
  } finally { f.close(); }
});
