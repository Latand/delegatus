import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, resolveConversationAlias, structuredClaimIdentity } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { readAgentProjection, subjectId } from "@/lib/agentState/store";
import { evaluateAgentState, fact, type AgentFacts, type AgentProjection } from "@/lib/agentState/model";
import { currentClaudeRecords } from "@/lib/agentState/testFixture";
import { fileSignature } from "@/lib/agentState/transcript";
import { AgentStateService } from "@/lib/agentState/service";
import { publishAgentProjection } from "@/lib/agentState/publication";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RuntimeSessionFenceError, runtimeEngineForHostKind, type RuntimeWriterStatus } from "@/lib/runtime/contracts";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";
import { codexRequestDigest, codexRequestIdentity } from "@/lib/runtime/codexRequestReceipt";
import type { RuntimeEvent } from "@/lib/runtime/engineHost";
import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import { FileRuntimeEventStore, readHostTurnRecord } from "@/lib/runtime/eventStore";
import { HandoffQueue, InMemoryHandoffQueueStore } from "@/lib/runtime/handoffQueue";
import { initializeRecipientInterruptionIndex, interruptionObligationDirectory, interruptionObligationId, interruptionObligationStore } from "@/lib/runtime/interruptionObligations";
import { streamingVoiceDelivery } from "@/lib/runtime/voiceDelivery";
import { RuntimeJournal } from "./journal";
import { readCandidateHandoffWork } from "./candidateHandoffWork";
import { candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, isCandidateHandoffCensus, mayBeIncumbentClaim, readCandidateHandoffRows, type CandidateHandoffCensus, type CandidateHandoffRow, type CandidateSettlementRow } from "./candidateLiveHandoff";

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
function storeQuietObservation(registry: AgentRegistry, key: RuntimeWriterStatus["sessionKey"], conversationId: string) {
  const entry = registry.hostEntry(key)!;
  const artifact = entry.artifactPath!;
  writeTranscript(artifact, []);
  const signature = fileSignature(fs.statSync(artifact, { bigint: true }));
  const subject = subjectId(entry);
  const at = Date.parse(fenceStartedAt);
  const evidence = { source: "native-transcript" as const, subjectRevision: "initial", observedAt: at, ref: signature };
  const transcript = fact({ artifact: createHash("sha256").update(artifact).digest("hex").slice(0, 24), signature,
    size: 0, bytesRead: 0, coveredFrom: 0, mtimeMs: at }, evidence);
  const facts: AgentFacts = {
    subject, transcript, engine: key.engine, revision: "initial",
    process: fact({ status: "alive", identity: entry.structuredHost!.process! }, { ...evidence, source: "proc" }),
    owner: fact("held", { ...evidence, source: "host-memory" }),
    turn: fact({ state: "absent", nativeId: null, localRef: null, opening: null, closing: null, at: null, tools: 0 }, evidence),
    activity: fact({ tools: 0, flags: [], providerRetry: false }, evidence), attention: fact([], evidence),
    obligations: fact([], { ...evidence, source: "operation-ledger", ref: key.engine === "claude" ? `background-ledger:${signature}` : "obligations" }),
  };
  const observation: AgentProjection = { version: 1, subject, entryKey: `${key.engine}:${key.sessionId}`, conversationId,
    observedEventCursor: 0, facts, verdict: evaluateAgentState(facts, at), revision: 0, pendingPublication: false, divergence: null, rssBytes: null };
  registry.agentStateWrite((file, _metrics, antigravity) => {
    if (key.engine === "antigravity") antigravity.set(subject, observation);
    else file.agentStates[subject] = observation;
  });
}

function storePriorGeneration(registry: AgentRegistry, key: RuntimeWriterStatus["sessionKey"], conversationId: ViewerConversationId) {
  const entry = registry.hostEntry(key)!;
  registry.agentStateWrite(file => {
    const conversation = file.conversations[resolveConversationAlias(file, conversationId)]!;
    conversation.generations.unshift({ ...conversation.generations[0]!, id: key.sessionId, path: entry.artifactPath! });
  });
  storeQuietObservation(registry, key, conversationId);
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
      else if (pid < 107) expect(registry.releaseStructuredHostClaim(key, incumbent, 3)).toBe(true);
      else expect(registry.terminateStructuredHost(key, identity(pid))).toBe(true);
    }
    const report = () => candidateHandoffAdopted(census, readCandidateHandoffRows(directory, sqlite, Object.keys(census)), owns, {
      processStatus: process => process.pid >= 107 ? "dead" : "alive",
      withoutOutstandingWork: rows => readCandidateHandoffWork(directory, sqlite, rows),
    });
    expect(report()).toEqual({ total: 10, completed: 10 });
    const delivery = registry.holdDelivery(subjects[5]!.conversationId, "queued", null, "text", [], null, { operationId: "held" });
    expect(report()).toEqual({ total: 10, completed: 9 });
    registry.recordDeliveryOutcome(delivery.id, "delivered");
    expect(report()).toEqual({ total: 10, completed: 10 });
  } finally { registry.close(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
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
    withoutOutstandingWork: rows => work ? quietCheckpoints(rows) : new Set(),
  })).toEqual({ total: 1, completed: 0 });
});

// Unit cases with no native ledger can attest only an already quiet checkpoint.
function quietCheckpoints(rows: ReadonlyMap<string, CandidateSettlementRow>) {
  return new Set([...rows].filter(([, row]) => row.work.quiet && row.work.eventCursor === 0).map(([key]) => key));
}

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
    processStatus: () => "alive", withoutOutstandingWork: rows => new Set(rows.keys()),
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

test("settlement cannot use an exit or release from a different process or writer epoch", () => {
  const row = host(100);
  const before = new Map([["host", row]]);
  const census = candidateHandoffCensus(before, () => true);
  const settled = { ...row, claimOwner: null };
  const evidence = {
    processStatus: () => "dead" as const,
    withoutOutstandingWork: quietCheckpoints,
  };
  expect(candidateHandoffAdopted(census, new Map([["host", settled]]), owns, evidence).completed).toBe(1);
  for (const replacement of [
    { ...settled, claimEpoch: 4 },
    { ...settled, structuredHost: { ...settled.structuredHost, writerClaimEpoch: 4 } },
    { ...settled, structuredHost: { ...settled.structuredHost, process: { ...identity(100), bootEpoch: "new-boot" } } },
    { ...settled, structuredHost: { ...settled.structuredHost, pendingAttention: ["permission-1"] } },
    ...["waitingOnApproval", "unrecognized"].map(flag => ({ ...settled, structuredHost: { ...settled.structuredHost, activeFlags: [flag] } })),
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
      withoutOutstandingWork: quietCheckpoints,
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
      processStatus: () => "alive", withoutOutstandingWork: quietCheckpoints,
    })).toEqual({ total: 1, completed: 0 });
    registry.upsert({ ...registry.readOnlySnapshot().entries[hostKey]!, status: "live", claimOwner: successor, claimEpoch: 4,
      structuredHost: { ...row.structuredHost, writerClaimEpoch: 4, activeTurnRef: "active-turn" } });
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 1, completed: 1 });
  } finally { registry.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

function handoffFixture(mode: "off" | "sqlite", fields: Partial<NonNullable<CandidateHandoffRow["structuredHost"]>> = {}, owner = incumbent, ownerAlive = () => true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-work-"));
  const filename = path.join(directory, "agent-registry.json");
  const key: RuntimeWriterStatus["sessionKey"] = { engine: runtimeEngineForHostKind(fields.kind) ?? "codex", sessionId: "fixture-host" };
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
  const registry = new AgentRegistry(filename, ownerAlive, undefined, { sqliteMode: mode });
  const openJournal = () => new RuntimeJournal(path.join(directory, "runtime-events.sqlite"), { structuredHosts: true, now: () => Date.parse(fenceStartedAt) });
  let journal = openJournal();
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
      processStatus: () => disposition,
      withoutOutstandingWork: rows => readCandidateHandoffWork(directory, sqlite, rows),
    });
  const cutDirectory = interruptionObligationDirectory(filename);
  return {
    registry, key, hostKey, artifactPath, conversationId, alias, directory, cutDirectory, fence, report,
    get journal() { return journal; },
    ledger: new FileRuntimeEventStore(path.join(directory, "structured-host-events")),
    reopenJournal() {
      journal.close();
      journal = openJournal();
    },
    adopt() {
      const released = registry.hostEntry(key)!;
      registry.upsert({ ...released, claimOwner: successor, claimEpoch: 4,
        structuredHost: { ...released.structuredHost!, writerClaimEpoch: 4 } });
    },
    release: () => expect(registry.releaseStructuredHostClaim(key, owner, 3)).toBe(true),
    terminate: () => expect(registry.terminateStructuredHost(key, identity(100))).toBe(true),
    close() {
      journal.close();
      registry.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  } as const;
}

test.each(["off", "sqlite"] as const)("the %s registry gate checks persisted queue and recovery work after exact writer release", async mode => {
  const f = handoffFixture(mode);
  const { registry, journal, directory, cutDirectory, conversationId, key, hostKey, artifactPath, alias, report } = f;
  try {
    f.release();
    expect(() => report()).toThrow("recipient interruption evidence is unavailable");
    await initializeRecipientInterruptionIndex(cutDirectory);
    expect(report()).toEqual({ total: 1, completed: 0 });
    publishSession(journal, conversationId, "other-generation");
    expect(report()).toEqual({ total: 1, completed: 0 });
    const earlier = { engine: "codex" as const, sessionId: "other-generation" };
    registry.upsert({ ...host(101), key: earlier, artifactPath: path.join(directory, "earlier.jsonl"), cwd: "", accountId: null, host: null });
    storePriorGeneration(registry, earlier, conversationId);
    expect(registry.terminateStructuredHost(earlier, identity(101))).toBe(true);
    publishSession(journal, conversationId, key.sessionId);
    const scope = { type: "session" as const, id: conversationId };
    journal.append({ scope, kind: "turn-started", payload: { turnId: "journal-turn" } });
    expect(report()).toEqual({ total: 1, completed: 0 });
    journal.append({ scope, kind: "turn-ended", payload: { turnId: "journal-turn" } });
    expect(report()).toEqual({ total: 1, completed: 1 });
    publishSession(journal, conversationId, key.sessionId, { capabilities: { nativeQueue: false } });
    const nativeSend = journal.executeOperation({ kind: "send", conversationId, operationId: "native-send", idempotencyKey: "native-send",
      policy: "queue", text: "start turn" });
    journal.transitionOperation(nativeSend.operationId, "turn-started", { turnId: "native-turn" });
    publishSession(journal, conversationId, key.sessionId);
    expect(journal.readSession({ conversationId })?.nativeTurnClaims).toHaveLength(1);
    expect(report()).toEqual({ total: 1, completed: 0 });
    journal.append({ scope, kind: "turn-ended", producer: { kind: "codex-app-server", eventKey: `engine-host:codex:${key.sessionId}:2` },
      payload: { conversationId, turnId: "native-turn" } });
    expect(report()).toEqual({ total: 1, completed: 0 });
    const ledger = new FileRuntimeEventStore(path.join(directory, "structured-host-events"));
    ledger.append(key.sessionId, { kind: "session-status", seq: 1, status: "idle" });
    expect(report()).toEqual({ total: 1, completed: 0 });
    ledger.append(key.sessionId, { kind: "turn-ended", seq: 2, turnId: "native-turn", status: "completed" });
    expect(report()).toEqual({ total: 1, completed: 1 });

    journal.append({ scope, kind: "attention", payload: { id: "permission", conversationId, kind: "permission" } });
    publishSession(journal, conversationId, key.sessionId); // A heartbeat can clear the projected attention ids.
    expect(report()).toEqual({ total: 1, completed: 0 });
    journal.append({ scope, kind: "attention-resolved", payload: { id: "permission", conversationId } });
    expect(report()).toEqual({ total: 1, completed: 1 });

    const method = "item/commandExecution/requestApproval";
    const approval = { threadId: key.sessionId, turnId: "fixture-turn" };
    const receipt = { identity: codexRequestIdentity("first-generation", method, 1, approval),
      receivedAt: fenceStartedAt, requestDigest: codexRequestDigest(approval) };
    ledger.append(key.sessionId, { kind: "attention", seq: 3, id: "approval", method, attention: approval, codexReceipt: receipt });
    expect(report()).toEqual({ total: 1, completed: 0 });
    ledger.append(key.sessionId, { kind: "turn-started", seq: 4, turnId: "later" });
    ledger.append(key.sessionId, { kind: "turn-ended", seq: 5, turnId: "later", status: "completed" });
    ledger.append(key.sessionId, { kind: "attention-resolved", seq: 6, id: "approval", resolution: "server-resolved",
      codexReceipt: { ...receipt, identity: { ...receipt.identity, generation: "different-generation" } } });
    expect(report()).toEqual({ total: 1, completed: 0 });
    ledger.append(key.sessionId, { kind: "attention-resolved", seq: 7, id: "approval", resolution: "server-resolved",
      codexReceipt: { ...receipt, serverResolution: { at: fenceStartedAt, outcome: "server-resolved" } } });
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
    const command = { kind: "native-queue" as const, conversationId, operationId: "native-add", idempotencyKey: "native-add",
      action: "add" as const, binding: { threadId: key.sessionId, accountId: null }, text: "queued input" };
    expect(journal.executeOperation(command).receipt.status).toBe("queued");
    expect(report()).toEqual({ total: 1, completed: 0 });
    journal.nativeQueueTransition(command.operationId, { phase: "refused", reason: "fixture refusal" });
    expect(report()).toEqual({ total: 1, completed: 1 });
    expect(registry.terminateStructuredHost(key, identity(100))).toBe(true);
    expect(report()).toEqual({ total: 1, completed: 0 });
    expect(report("dead")).toEqual({ total: 1, completed: 1 });
    publishSession(journal, conversationId, key.sessionId, { capabilities: { nativeQueue: false } });
    const send = journal.executeOperation({ kind: "send", conversationId, operationId: "journal-send", idempotencyKey: "journal-send",
      policy: "queue", text: "pending input" });
    journal.transitionOperation(send.operationId, "uncertain");
    expect(report("dead")).toEqual({ total: 1, completed: 0 });
    journal.transitionOperation(send.operationId, "delivered", {}, { confirmedDelivery: true });
    expect(report("dead")).toEqual({ total: 1, completed: 1 });
    publishSession(journal, conversationId, key.sessionId);
    const queued = journal.executeOperation({ ...command, operationId: "second-add", idempotencyKey: "second-add" });
    const input = [{ type: "text" as const, text: command.text }];
    journal.nativeQueueTransition(queued.operationId, { phase: "prepared", input });
    expect(journal.nativeQueueTransition(queued.operationId, { phase: "observed-queued", submission: {
      id: "native-entry", clientUserMessageId: queued.operationId, input,
    } }).receipt.status).toBe("applied");
    expect(report("dead")).toEqual({ total: 1, completed: 0 });
  } finally { f.close(); }
});

test("two settled recipients with 257 discharged interruptions can transfer together", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-recovery-"));
  const filename = path.join(directory, "agent-registry.json");
  const journal = new RuntimeJournal(path.join(directory, "runtime-events.sqlite"), { now: () => Date.parse(fenceStartedAt) });
  const recipients = ["first", "second"].map(sessionId => ({
    key: { engine: "codex" as const, sessionId }, conversationId: `conversation_${sessionId}` as const,
    hostKey: `codex:${sessionId}`, artifactPath: path.join(directory, `${sessionId}.jsonl`),
  }));
  fs.writeFileSync(filename, JSON.stringify({ version: 2, entries: {}, receipts: {},
    conversations: Object.fromEntries(recipients.map(({ key, conversationId, artifactPath }) => [conversationId, {
      id: conversationId, engine: key.engine, generations: [{ id: key.sessionId, path: artifactPath, accountId: null }],
      turn: { state: "terminal", source: "lifecycle", terminalAt: fenceStartedAt },
    }])),
  }));
  const registry = new AgentRegistry(filename, () => true, undefined, { sqliteMode: "off" });
  try {
    const cutDirectory = interruptionObligationDirectory(filename);
    fs.mkdirSync(cutDirectory, { recursive: true });
    for (const [i, { key, hostKey, conversationId, artifactPath }] of recipients.entries()) {
      publishSession(journal, conversationId, key.sessionId);
      registry.upsert({ ...host(100 + i), key, artifactPath, cwd: "", accountId: null, host: null });
      storeQuietObservation(registry, key, conversationId);
      for (let n = 0; n < 129 - i; n++) {
        const cut = { version: 1, engine: key.engine, hostKey, conversationId, path: artifactPath,
          claimEpoch: 3, boundary: `cut-${n}`, turnRef: null, owner: null, reason: "viewer-release",
          recordedAt: fenceStartedAt, seat: null, checkpoint: { lastEventKind: null, lastEventAt: null },
          state: "discharged", operationId: null, attempts: 0, resolvedAt: fenceStartedAt, resolution: "settled" };
        const id = interruptionObligationId(cut);
        fs.writeFileSync(path.join(cutDirectory, `${id}.json`), JSON.stringify({ ...cut, id }));
      }
    }
    await initializeRecipientInterruptionIndex(cutDirectory);
    const census = candidateHandoffCensus(readCandidateHandoffRows(directory, false), () => true);
    for (const { key } of recipients) expect(registry.releaseStructuredHostClaim(key, incumbent, 3)).toBe(true);
    const report = () => candidateHandoffAdopted(census, readCandidateHandoffRows(directory, false), owns, {
      processStatus: () => "alive", withoutOutstandingWork: rows => readCandidateHandoffWork(directory, false, rows),
    });
    expect(report()).toEqual({ total: 2, completed: 2 });
    const second = recipients[1]!;
    interruptionObligationStore(cutDirectory).record({ conversationId: second.conversationId, hostKey: second.hostKey,
      engine: second.key.engine, path: second.artifactPath, owner: null, claimEpoch: 3, turnRef: null, boundary: "still-owed",
      reason: "viewer-release", recordedAt: fenceStartedAt, checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null });
    expect(report()).toEqual({ total: 2, completed: 1 });
  } finally { registry.close(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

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

test.each(["off", "sqlite"] as const)("the %s gate follows native status after the last completed turn", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "turn-started", seq: 1, turnId: "old" });
    append({ kind: "turn-ended", seq: 2, turnId: "old", status: "completed" });
    expect(f.report().completed).toBe(1);
    append({ kind: "session-status", seq: 3, status: "active", activeFlags: ["waitingForApproval"] });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 4, turnId: "old", status: "interrupted" });
    expect(f.report().completed).toBe(0);
    append({ kind: "session-status", seq: 5, status: "unhosted", activeFlags: [] });
    expect(f.report().completed).toBe(0);
    f.terminate();
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "session-status", seq: 6, status: "idle", activeFlags: ["waitingOnUserInput"] });
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "session-status", seq: 7, status: "idle", activeFlags: ["native-queue"] });
    expect(f.report("dead").completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate waits for the matching answer to a nonblocking question", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    const method = "item/tool/requestUserInput";
    const attention = { threadId: f.key.sessionId, turnId: "asking", isBlocking: false, questions: [{ id: "choice", question: "Which one?" }] };
    const receipt = { identity: codexRequestIdentity("generation", method, 1, attention),
      receivedAt: fenceStartedAt, requestDigest: codexRequestDigest(attention) };
    append({ kind: "turn-started", seq: 1, turnId: "asking" });
    append({ kind: "attention", seq: 2, method, id: "question", attention, codexReceipt: receipt });
    append({ kind: "turn-ended", seq: 3, turnId: "asking", status: "completed" });
    expect(f.report().completed).toBe(0);
    append({ kind: "attention-resolved", seq: 4, id: "question", resolution: "server-resolved",
      codexReceipt: { ...receipt, identity: { ...receipt.identity, generation: "earlier" } } });
    expect(f.report().completed).toBe(0);
    append({ kind: "attention-resolved", seq: 5, id: "question", resolution: "server-resolved",
      codexReceipt: { ...receipt, serverResolution: { at: fenceStartedAt, outcome: "server-resolved" } } });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

for (const order of ["before", "after"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s fence preserves a newer cursor on termination ${order} the second census`, async mode => {
    const f = handoffFixture(mode);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
      expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, eventCursor: 12 }, "idle", incumbent, 3)).toBeTruthy();
      if (order === "before") f.terminate();
      const persisted: unknown = JSON.parse(JSON.stringify(f.fence(order === "before" ? "dead" : "alive")));
      if (!isCandidateHandoffCensus(persisted)) throw new Error("invalid persisted census");
      expect(persisted[f.hostKey]).toMatchObject({ eventCursor: 12 });
      if (order === "after") {
        f.release();
        expect(f.report("alive", persisted).completed).toBe(0);
        f.terminate();
      }
      expect(f.report("dead", persisted).completed).toBe(0);
      for (let seq = 1; seq < 12; seq++) f.ledger.append(f.key.sessionId, { kind: "session-status", seq, status: "idle" });
      expect(f.report("dead", persisted).completed).toBe(0);
      f.ledger.append(f.key.sessionId, { kind: "session-status", seq: 12, status: "idle" });
      expect(f.report("dead", persisted).completed).toBe(1);
      const retired = readCandidateHandoffRows(f.directory, mode === "sqlite", [f.hostKey]).get(f.hostKey)!;
      expect(retired.hostExitCheckpoint).toMatchObject({ process: identity(100), writerClaimEpoch: 3, eventCursor: 12 });
      const receipt = retired.hostExitCheckpoint!;
      for (const mismatch of [undefined, { ...receipt, process: identity(101) }, { ...receipt, writerClaimEpoch: 4 }]) {
        const rows = new Map([[f.hostKey, { ...retired, hostExitCheckpoint: mismatch }]]);
        expect(candidateHandoffAdopted(persisted, rows, owns, {
          processStatus: () => "dead", withoutOutstandingWork: clear => new Set(clear.keys()),
        }).completed).toBe(0);
      }
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s gate discharges the exact fenced turn after its host columns clear", async mode => {
  const f = handoffFixture(mode, { activeTurnRef: "fenced", eventCursor: 3 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const legacyCensus = { [f.hostKey]: { epoch: 3, process: identity(100), claimOwner: incumbent,
      eventCursor: 3, quiet: false, activeTurn: { id: "fenced", cursor: 3 } } };
    const scope = { type: "session" as const, id: f.conversationId };
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "turn-started", seq: 1, turnId: "fenced" });
    append({ kind: "turn-ended", seq: 2, turnId: "fenced", status: "completed" });
    append({ kind: "turn-started", seq: 3, turnId: "fenced" });
    f.journal.append({ scope, kind: "turn-started", payload: { turnId: "fenced" } });
    f.terminate();
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "turn-started", seq: 4, turnId: "unrelated" });
    append({ kind: "turn-ended", seq: 5, turnId: "unrelated", status: "completed" });
    f.journal.append({ scope, kind: "turn-ended", payload: { turnId: "unrelated" } });
    expect(f.report("dead").completed).toBe(0);
    expect(f.report("dead", legacyCensus).completed).toBe(0);
    append({ kind: "turn-ended", seq: 6, turnId: "fenced", status: "completed" });
    f.journal.append({ scope, kind: "turn-ended", payload: { turnId: "fenced" } });
    expect(f.report("unverified").completed).toBe(0);
    expect(f.report("dead", legacyCensus).completed).toBe(1);
    expect(f.report("dead").completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate checks outstanding work on a retired journal alias", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    f.release();
    const historic = { host: "dead", writerClaim: null, turn: "unknown" };
    publishSession(f.journal, f.alias, "prior-session", historic);
    expect(f.report().completed).toBe(0);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    expect(f.report().completed).toBe(0);
    const earlier = { engine: "codex" as const, sessionId: "prior-session" };
    f.registry.upsert({ ...host(101), key: earlier, artifactPath: path.join(f.directory, "prior.jsonl"), cwd: "", accountId: null, host: null });
    storePriorGeneration(f.registry, earlier, f.alias);
    expect(f.registry.terminateStructuredHost(earlier, identity(101))).toBe(true);
    expect(f.report().completed).toBe(1);
    const append = f.ledger.append.bind(f.ledger, "prior-session");
    const method = "item/tool/requestUserInput";
    const question = { threadId: "prior-session", turnId: "asking", isBlocking: false };
    const receipt = { identity: codexRequestIdentity("prior-generation", method, 1, question),
      receivedAt: fenceStartedAt, requestDigest: codexRequestDigest(question) };
    append({ kind: "attention", seq: 1, method, id: "prior-question", attention: question, codexReceipt: receipt });
    expect(f.report().completed).toBe(0);
    append({ kind: "attention-resolved", seq: 2, id: "prior-question", resolution: "host-restarted",
      codexReceipt: { ...receipt, recovery: { at: fenceStartedAt, outcome: "callback-unavailable", reason: "process-lost" } } });
    expect(f.report().completed).toBe(0);
    append({ kind: "attention-resolved", seq: 3, id: "prior-question", resolution: "server-resolved",
      codexReceipt: { ...receipt, serverResolution: { at: fenceStartedAt, outcome: "server-resolved" } } });
    expect(f.report().completed).toBe(1);
    const scope = { type: "session" as const, id: f.alias };
    f.journal.append({ scope, kind: "attention", payload: { id: "question", conversationId: f.alias, kind: "question" } });
    expect(f.report().completed).toBe(0);
    f.journal.append({ scope, kind: "attention-resolved", payload: { id: "question", conversationId: f.alias } });
    expect(f.report().completed).toBe(1);
    publishSession(f.journal, f.alias, "prior-session", { capabilities: { nativeQueue: false } });
    const send = f.journal.executeOperation({ kind: "send", conversationId: f.alias, operationId: "alias-send",
      idempotencyKey: "alias-send", policy: "queue", text: "pending delivery" });
    f.journal.transitionOperation(send.operationId, "uncertain");
    publishSession(f.journal, f.alias, "prior-session", historic);
    expect(f.report().completed).toBe(0);
    f.journal.transitionOperation(send.operationId, "delivered", {}, { confirmedDelivery: true });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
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

test.each(["off", "sqlite"] as const)("the %s fence refreshes an unmarked terminal checkpoint before exact exit", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
    expect(f.registry.setStructuredHostClaimed(f.key, {
      ...columns, process: null, exitProcess: identity(100), eventCursor: 12,
    }, "unhosted", incumbent, 3, true)).toBeTruthy();
    const persisted: unknown = JSON.parse(JSON.stringify(f.fence()));
    if (!isCandidateHandoffCensus(persisted)) throw new Error("invalid detached census");
    expect(persisted[f.hostKey]).toMatchObject({ eventCursor: 12 });
    f.terminate();
    expect(f.report("dead", persisted)).toEqual({ total: 1, completed: 0 });
    for (let seq = 1; seq <= 11; seq++) f.ledger.append(f.key.sessionId, { seq, kind: "session-status", status: "idle" });
    expect(f.report("dead", persisted).completed).toBe(0);
    f.ledger.append(f.key.sessionId, { seq: 12, kind: "session-status", status: "idle" });
    expect(f.report("dead", persisted).completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s fence requires a later native end for each observed turn", async mode => {
  const f = handoffFixture(mode, { activeTurnRef: "first", eventCursor: 1 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
    expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, eventCursor: 2, activeTurnRef: "second" },
      "live", incumbent, 3)).toBeTruthy();
    const persisted: unknown = JSON.parse(JSON.stringify(f.fence()));
    if (!isCandidateHandoffCensus(persisted)) throw new Error("invalid multi-turn census");
    f.terminate();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    // Only the first checkpoint names the first turn. The ledger has no start to rediscover.
    append({ kind: "session-status", seq: 1, status: "active" });
    append({ kind: "turn-started", seq: 2, turnId: "second" });
    append({ kind: "turn-ended", seq: 3, turnId: "second", status: "completed" });
    expect(f.report("dead", persisted)).toEqual({ total: 1, completed: 0 });
    append({ kind: "turn-ended", seq: 4, turnId: "first", status: "completed" });
    expect(f.report("dead", persisted).completed).toBe(1);
  } finally { f.close(); }
});

for (const first of ["turn", "question"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate retains both obligations when the ${first} settles first`, async mode => {
    const f = handoffFixture(mode, {
      kind: "claude-broker", activeTurnRef: "asking", eventCursor: 2, activeFlags: ["waitingOnUserInput"],
      pendingAttention: ["choice"], pendingToolUses: [{ id: "choice", toolUseId: "native-choice" }],
      pendingQuestions: [{ id: "choice", toolUseId: "native-choice", tool: "AskUserQuestion",
        questions: [{ prompt: "Continue?", options: [] }], since: fenceStartedAt }],
    });
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "claude-broker" });
      f.terminate();
      const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
      append({ kind: "turn-started", seq: 1, turnId: "asking" });
      // The question is known from the checkpoint even when only its answer reaches the ledger.
      append({ kind: "attention-resolved", seq: 2, id: "other", resolution: "answered" });
      const end = (seq: number) => append({ kind: "turn-ended", seq, turnId: "asking", status: "completed" });
      const answer = (seq: number) => append({ kind: "attention-resolved", seq, id: "choice", resolution: "answered" });
      expect(f.report("dead").completed).toBe(0);
      if (first === "turn") end(3);
      else answer(3);
      expect(f.report("dead").completed).toBe(0);
      if (first === "turn") answer(4);
      else end(4);
      expect(f.report("dead").completed).toBe(1);
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s gate accepts a matching native end after transport loss", async mode => {
  const f = handoffFixture(mode, { activeTurnRef: "fenced", eventCursor: 1 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.terminate();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "turn-started", seq: 1, turnId: "fenced" });
    append({ kind: "session-status", seq: 2, status: "unhosted" });
    append({ kind: "session-status", seq: 3, status: "idle" });
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "turn-ended", seq: 4, turnId: "fenced", status: "completed" });
    append({ kind: "session-status", seq: 5, status: "idle" });
    expect(readHostTurnRecord(f.key.sessionId, { directory: path.join(f.directory, "structured-host-events") }))
      .toMatchObject({ turn: { closed: { by: "session-status", seq: 2 } } });
    expect(f.report("dead").completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate matches restated native starts to their next end", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "turn-started", seq: 1, turnId: "resumed" });
    append({ kind: "session-status", seq: 2, status: "dead" });
    append({ kind: "turn-started", seq: 3, turnId: "resumed" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 4, turnId: "resumed", status: "completed" });
    append({ kind: "session-status", seq: 5, status: "idle" });
    expect(f.report().completed).toBe(1);
    append({ kind: "turn-started", seq: 6, turnId: "resumed" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-started", seq: 7, turnId: "other" });
    append({ kind: "turn-ended", seq: 8, turnId: "resumed", status: "completed" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 9, turnId: "other", status: "completed" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s fence carries a checkpoint-only turn across incumbent reconnect", async mode => {
  const writer = identity(80);
  const owner = `structured-host:${JSON.stringify(writer)}`;
  const endpoint = "codex-unix:fixture-listener";
  const f = handoffFixture(mode, { activeTurnRef: "initial", endpoint }, owner);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const reclaimed = f.registry.claimStructuredHost(f.key, writer, { reconnectCodex: { endpoint, process: identity(100) } });
    expect(reclaimed).toMatchObject({ claimOwner: owner, claimEpoch: 4 });
    const columns = { ...reclaimed!.structuredHost!, activeTurnRef: null };
    expect(f.registry.setStructuredHostClaimed(f.key, columns, "idle", owner, 4)).toBeTruthy();
    const census = f.fence();
    expect(census[f.hostKey]).toMatchObject({ epoch: 4, turns: [{ id: "initial", cursor: 0 }] });
    expect(f.registry.releaseStructuredHostClaim(f.key, owner, 4)).toBe(true);
    expect(f.report("alive", census)).toEqual({ total: 1, completed: 0 });
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 1, turnId: "other", status: "completed" });
    expect(f.report("alive", census).completed).toBe(0);
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 2, turnId: "initial", status: "completed" });
    expect(f.report("alive", census).completed).toBe(1);
    // With new native work still open, a verified successor can take custody.
    f.ledger.append(f.key.sessionId, { kind: "turn-started", seq: 3, turnId: "next" });
    expect(f.report("alive", census).completed).toBe(0);
    const candidate = identity(81);
    const adopted = f.registry.claimStructuredHost(f.key, candidate, { reconnectCodex: { endpoint, process: identity(100) } });
    expect(adopted?.claimEpoch).toBe(5);
    const rows = readCandidateHandoffRows(f.directory, mode === "sqlite", [f.hostKey]);
    expect(candidateHandoffAdopted(census, rows, () => false).completed).toBe(0);
    expect(candidateHandoffAdopted(census, rows, (claim, native) =>
      claim === adopted!.claimOwner && native.pid === 100).completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate requires ledger coverage for each retired alias", async mode => {
  const f = handoffFixture(mode);
  const prior = { engine: "codex" as const, sessionId: "prior-session" };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    publishSession(f.journal, f.alias, prior.sessionId, { host: "dead", writerClaim: null, turn: "unknown" });
    f.release();
    expect(f.report().completed).toBe(0);
    const row = host(101);
    f.registry.upsert({ ...row, key: prior, artifactPath: path.join(f.directory, "prior-session.jsonl"),
      cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost, eventCursor: 12 } });
    storePriorGeneration(f.registry, prior, f.alias);
    expect(f.report().completed).toBe(0);
    const idle = (seq: number) => f.ledger.append(prior.sessionId, { kind: "session-status", seq, status: "idle" });
    for (let seq = 1; seq < 12; seq++) idle(seq);
    expect(f.report().completed).toBe(0);
    expect(f.registry.terminateStructuredHost(prior, identity(101))).toBe(true);
    expect(f.report().completed).toBe(0);
    idle(12);
    expect(f.report().completed).toBe(1);
    f.journal.append({ scope: { type: "session", id: f.alias }, kind: "turn-ended",
      producer: { kind: "codex-app-server", eventKey: `engine-host:codex:${prior.sessionId}:13` },
      payload: { conversationId: f.alias, turnId: "prior" } });
    expect(f.report().completed).toBe(0);
    f.ledger.append(prior.sessionId, { kind: "turn-ended", seq: 13, turnId: "prior", status: "completed" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate retains a retired alias's checkpoint-only work", async mode => {
  const f = handoffFixture(mode);
  const prior = { engine: "codex" as const, sessionId: "prior-session" };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    publishSession(f.journal, f.alias, prior.sessionId, { host: "dead", writerClaim: null, turn: "unknown" });
    f.release();
    const row = host(101);
    f.registry.upsert({ ...row, key: prior, artifactPath: path.join(f.directory, "prior-session.jsonl"),
      cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost,
        eventCursor: 12, activeTurnRef: "prior-turn", pendingAttention: ["prior-question"], activeFlags: ["waitingForApproval"] } });
    storePriorGeneration(f.registry, prior, f.alias);
    expect(f.registry.terminateStructuredHost(prior, identity(101))).toBe(true);
    const append = f.ledger.append.bind(f.ledger, prior.sessionId);
    for (let seq = 1; seq <= 12; seq++) append({ kind: "session-status", seq, status: "idle" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 13, turnId: "prior-turn", status: "completed" });
    append({ kind: "attention-resolved", seq: 14, id: "different", resolution: "answered" });
    expect(f.report().completed).toBe(0);
    append({ kind: "attention-resolved", seq: 15, id: "prior-question", resolution: "answered" });
    expect(f.report().completed).toBe(1);
    f.registry.upsert({ ...row, key: prior, artifactPath: path.join(f.directory, "prior-session.jsonl"),
      cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost, eventCursor: 15, attentionVerified: false } });
    expect(f.report().completed).toBe(0);
    expect(f.registry.terminateStructuredHost(prior, identity(101))).toBe(true);
    expect(f.report().completed).toBe(0);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate keeps a native approval wait through replay of a historical turn", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "session-status", seq: 1, status: "active", activeFlags: ["waitingForApproval"] });
    append({ kind: "turn-started", seq: 2, turnId: "historical" });
    append({ kind: "turn-ended", seq: 3, turnId: "historical", status: "completed" });
    expect(f.report().completed).toBe(0);
    append({ kind: "session-status", seq: 4, status: "idle" });
    expect(f.report().completed).toBe(1);
    append({ kind: "turn-started", seq: 5, turnId: "current" });
    append({ kind: "session-status", seq: 6, status: "active" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 7, turnId: "current", status: "completed" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate reconciles partial voice delivery by identity and content", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "session-status", seq: 1, status: "idle" });
    const progress = { kind: "realtime-delivery-progress" as const, deliveryId: "partial", digest: "content", responseIndex: 0, offset: 4 };
    append({ ...progress, seq: 2 });
    expect(f.report().completed).toBe(0);
    const ack = { kind: "realtime-delivery-acknowledged" as const, deliveryId: progress.deliveryId, digest: progress.digest };
    append({ ...ack, seq: 3, deliveryId: "other" });
    append({ ...ack, seq: 4, digest: "different" });
    expect(f.report().completed).toBe(0);
    append({ ...ack, seq: 5 });
    expect(f.report().completed).toBe(1);
    const delivery = streamingVoiceDelivery({ sourceTurnId: "speaking", chunkIndex: 0, startOffset: 0, endOffset: 8, text: "response" });
    append({ kind: "voice-chunk", seq: 6, delivery, turnId: "speaking" });
    const digest = createHash("sha256").update(JSON.stringify(delivery.responses)).digest("hex");
    append({ ...progress, seq: 7, deliveryId: delivery.deliveryId, digest });
    append({ kind: "turn-ended", seq: 8, turnId: "other", status: "interrupted" });
    expect(f.report().completed).toBe(0);
    append({ kind: "turn-ended", seq: 9, turnId: "speaking", status: "interrupted" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate settles a retained turn after the exact process exits", async mode => {
  const f = handoffFixture(mode, { activeTurnRef: "retained", eventCursor: 1 });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "session-status", seq: 1, status: "idle" });
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "turn-ended", seq: 2, turnId: "other", status: "completed" });
    append({ kind: "session-status", seq: 3, status: "idle" });
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "turn-ended", seq: 4, turnId: "retained", status: "completed" });
    append({ kind: "session-status", seq: 5, status: "idle" });
    expect(f.report("alive").completed).toBe(0);
    expect(f.report("unverified").completed).toBe(0);
    expect(f.report("dead").completed).toBe(1);
  } finally { f.close(); }
});

for (const pending of [false, true]) {
  test.each(["off", "sqlite"] as const)(`the %s gate retains the ${pending ? "waiting" : "quiet"} writer checkpoint through signal-domain retirement`, async mode => {
    const domain = { policyVersion: 1 as const, monitor: identity(101), bubblewrap: identity(102), init: identity(103), native: identity(100),
      directory: os.tmpdir(), scope: "/fixture.scope", pidNamespace: "pid:[1]", userNamespace: "user:[1]" };
    const f = handoffFixture(mode, { signalDomain: domain }, incumbent, () => false);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
      expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, eventCursor: 1, pendingAttention: pending ? ["retiring-question"] : [] }, "idle", incumbent, 3)).toBeTruthy();
      expect(f.registry.settleStructuredTerminationSurvivors(f.key, domain.native, [])).toBe(true);
      const retired = f.registry.readOnlySnapshot().entries[f.hostKey]!;
      expect(retired.hostExitCheckpoint).toMatchObject({ eventCursor: 1, process: domain.native, writerClaimEpoch: 3 });
      const terminal = f.registry.setStructuredHostClaimed(f.key, {
        ...retired.structuredHost!, eventCursor: 3, pendingAttention: [], process: null, exitProcess: domain.native,
      }, "unhosted", incumbent, 3, true);
      expect(terminal?.hostExitCheckpoint).toMatchObject({ eventCursor: 3, process: domain.native, writerClaimEpoch: 3 });
      const census = f.fence("dead");
      const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
      append({ kind: "session-status", seq: 1, status: "idle" });
      append({ kind: "session-status", seq: 2, status: "idle" });
      expect(f.report("dead", census).completed).toBe(0);
      f.terminate();
      expect(f.report("dead", census).completed).toBe(0);
      append({ kind: "session-status", seq: 3, status: "idle" });
      expect(f.report("dead", census).completed).toBe(pending ? 0 : 1);
      if (pending) {
        append({ kind: "attention-resolved", seq: 4, id: "retiring-question", resolution: "answered" });
        expect(f.report("dead", census).completed).toBe(1);
      }
    } finally { f.close(); }
  });
}

function publishNative(f: ReturnType<typeof handoffFixture>, event: RuntimeEvent, key = f.key) {
  f.ledger.append(key.sessionId, event);
  const projection = projectEngineHostEvent(f.conversationId, `${key.engine}:${key.sessionId}`, event);
  if (projection) f.journal.append(projection);
}

test.each(["off", "sqlite"] as const)("the %s gate follows the turn the named writer still claims", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    const turn = "writer-turn";
    const end = (seq: number, turnId: string) => publishNative(f, { seq, kind: "turn-ended", status: "completed", turnId });
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    end(1, turn);
    publishSession(f.journal, f.conversationId, f.key.sessionId, {
      writerClaim: `${incumbent}:3`, turn: "running", activeTurnId: turn,
    });
    end(2, "other-turn");
    f.release();
    expect(f.journal.readSession({ conversationId: f.conversationId })).toMatchObject({
      turn: "idle", activeTurnId: null, nativeTurnClaims: [], writerStatus: { activeTurnId: turn, writerClaim: `${incumbent}:3` },
    });
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    end(3, turn);
    expect(f.report().completed).toBe(1);

    // The structured publisher records its native cursor. A later native end
    // can settle this observation while projection of that end is still pending.
    publishSession(f.journal, f.conversationId, f.key.sessionId, {
      writerClaim: `${incumbent}:3`, turn: "running", activeTurnId: turn,
    }, `structured-host:${f.hostKey}:3:3:active:${turn}:`);
    end(4, "other-turn");
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 5, turnId: turn, status: "completed" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate keeps the writer's native ordering after compaction", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    const turnId = "writer-turn";
    const end = { kind: "turn-ended", seq: 1, turnId, status: "completed" } as const;
    f.ledger.append(f.key.sessionId, end);
    publishSession(f.journal, f.conversationId, f.key.sessionId, {
      writerClaim: `${incumbent}:3`, turn: "running", activeTurnId: turnId,
    }, `structured-host:${f.hostKey}:3:1:active:${turnId}:`);
    f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, end)!);
    f.release();
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.journal.compact(1);
    f.journal.maintainProducerReceipts();
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { ...end, seq: 2 });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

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

for (const disposition of ["published", "pending", "exited"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate orders a delayed end against a ${disposition} agent-state observation`, async mode => {
    const refused = disposition !== "published";
    const f = handoffFixture(mode, {}, observedOwner);
    const end = { kind: "turn-ended", seq: 1, turnId: "observed-running", status: "completed" } as const;
    const client = observationClient(f, refused);
    let nativeStatus: ProcessIdentityStatus = "alive";
    const service = new AgentStateService({
      registry: f.registry, now: () => Date.parse(fenceStartedAt), owns: () => true, process: subject => subject.pid === 100 ? nativeStatus : "alive",
      memory: () => ({ activeTurnRef: end.turnId, pendingAttention: [], eventCursor: end.seq }),
      release: "fixture", publish: (row, current) => publishAgentProjection(f.registry, client, row, current),
    });
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
      f.ledger.append(f.key.sessionId, end);
      writeTranscript(f.artifactPath, [{ type: "event_msg", timestamp: fenceStartedAt,
        payload: { type: "task_started", turn_id: end.turnId } }]);
      const entry = f.registry.hostEntry(f.key)!;
      const reconciled = service.reconcile(entry);
      if (refused) {
        await expect(reconciled).rejects.toBeInstanceOf(RuntimeSessionFenceError);
        expect(readAgentProjection(f.registry, subjectId(entry))).toMatchObject({
          pendingPublication: true, facts: { turn: { value: { localRef: end.turnId }, evidence: { ref: "seq:1" } } },
        });
        expect(f.registry.readOnlySnapshot().conversations[f.conversationId]!.turn.state).toBe("terminal");
      } else {
        await reconciled;
      }
      expect(f.journal.readSession({ conversationId: f.conversationId })?.writerStatus).toMatchObject({
        turn: refused ? "idle" : "running", activeTurnId: refused ? null : end.turnId, writerClaim: `${observedOwner}:3`,
      });
      if (disposition === "exited") {
        f.terminate();
        nativeStatus = "dead";
        await service.request();
        expect(readAgentProjection(f.registry, subjectId(entry))).toMatchObject({ pendingPublication: false,
          verdict: { state: "dead" }, facts: { turn: { determined: true, value: { state: "open", localRef: end.turnId } } } });
      } else {
        f.release();
      }
      expect(f.report(nativeStatus)).toEqual({ completed: 0, total: 1 });
      f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, end)!);
      expect(f.report(nativeStatus).completed).toBe(0);
      f.journal.compact(1);
      f.journal.maintainProducerReceipts();
      expect(f.report(nativeStatus).completed).toBe(0);
      f.ledger.append(f.key.sessionId, { ...end, seq: 2 });
      expect(f.report(nativeStatus).completed).toBe(1);
    } finally { service.stop(); f.close(); }
  });
}

function idleObserver(f: ReturnType<typeof handoffFixture>, cursor: number, refuse = false) {
  const client = observationClient(f, refuse);
  return new AgentStateService({ registry: f.registry, now: () => Date.parse(fenceStartedAt), owns: () => true,
    process: () => "alive", memory: () => ({ activeTurnRef: null, pendingAttention: [], eventCursor: cursor }),
    release: "fixture", publish: (row, current) => publishAgentProjection(f.registry, client, row, current) });
}

test.each(["off", "sqlite"] as const)("the %s gate retains a native-open and idle-memory conflict until adoption", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, status: "completed", turnId: "observed-turn" });
    writeTranscript(f.artifactPath, [{ type: "event_msg", timestamp: fenceStartedAt,
      payload: { type: "task_started", turn_id: "observed-turn" } }]);
    const observed = await service.reconcile(f.registry.hostEntry(f.key)!);
    expect(observed).toMatchObject({ divergence: "native-open-memory-idle", pendingPublication: false,
      facts: { turn: { determined: false } } });
    f.release();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    writeTranscript(f.artifactPath, ["task_started", "task_complete"].map(type => ({
      type: "event_msg", timestamp: fenceStartedAt, payload: { type, turn_id: "other-turn" },
    })));
    expect(await service.reconcile(f.registry.hostEntry(f.key)!)).toMatchObject({
      facts: { turn: { value: { state: "closed", nativeId: "other-turn" } } },
    });
    expect(f.report().completed).toBe(0);
    f.adopt();
    expect(f.report()).toEqual({ completed: 1, total: 1 });
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate keeps an unpublished turn through a different turn's terminal refresh", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1, true);
  service.ports.memory = () => ({ activeTurnRef: "owed-turn", eventCursor: 1, pendingAttention: [] });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, status: "completed", turnId: "other-turn" });
    writeTranscript(f.artifactPath, ["task_started", "task_complete"].map(type => ({
      type: "event_msg", timestamp: fenceStartedAt, payload: { type, turn_id: "other-turn" },
    })));
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    await expect(observe()).rejects.toBeInstanceOf(RuntimeSessionFenceError);
    f.release();
    expect(f.report().completed).toBe(0);
    service.ports.memory = () => null;
    expect(await observe()).toMatchObject({ facts: { turn: { value: { state: "closed", nativeId: "other-turn" } } } });
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 2, status: "completed", turnId: "other-turn" });
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 3, status: "completed", turnId: "owed-turn" });
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

for (const available of [true, false]) {
  test.each(["off", "sqlite"] as const)(`the %s gate reconciles a predecessor conflict with ${available ? "retained" : "missing"} cursor evidence`, async mode => {
    const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
    const service = idleObserver(f, 3);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
      publishNative(f, { kind: "turn-ended", seq: 1, status: "completed", turnId: "observed-turn" });
      const record = (type: string) => ({ type: "event_msg", timestamp: fenceStartedAt, payload: { type, turn_id: "observed-turn" } });
      writeTranscript(f.artifactPath, [record("task_started")]);
      const entry = f.registry.hostEntry(f.key)!;
      expect(await service.reconcile(entry)).toMatchObject({ observedEventCursor: 3, facts: { turn: { determined: false } } });
      f.registry.agentStateWrite(file => {
        const previous = file.agentStates[subjectId(entry)]!;
        delete previous.observedEventCursor;
        delete previous.nativeConflicts;
        if (!available) {
          const row = Object.values(file.agentStateJournal).find(row => row.subject === previous.subject)!;
          row.evidence = row.evidence.filter(e => e.source !== "host-memory" || e.ref !== "seq:3");
        }
      });
      f.release();
      expect(f.report().completed).toBe(0);
      writeTranscript(f.artifactPath, [record("task_complete")], true);
      expect(await service.reconcile(f.registry.hostEntry(f.key)!)).toMatchObject({ ...(available ? { observedEventCursor: 3 } : { handoffCoverageUnknown: true }),
        facts: { turn: { value: { state: "closed", nativeId: "observed-turn" } } } });
      expect(f.report().completed).toBe(0);
      for (const seq of [2, 3]) {
        f.ledger.append(f.key.sessionId, { kind: "session-status", seq, status: "idle" });
        expect(f.report().completed).toBe(available && seq === 3 ? 1 : 0);
      }
      f.adopt();
      expect(f.report().completed).toBe(1);
    } finally { service.stop(); f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s gate requires the observed transcript to belong to the fenced generation", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "session-status", seq: 1, status: "idle" });
    writeTranscript(f.artifactPath, [{ type: "event_msg", timestamp: fenceStartedAt, payload: { type: "task_started", turn_id: "owed-turn" } }]);
    const other = path.join(f.directory, "different.jsonl");
    writeTranscript(other, ["task_started", "task_complete"].map(type => ({
      type: "event_msg", timestamp: fenceStartedAt, payload: { type, turn_id: "different-turn" },
    })));
    f.registry.upsert({ ...f.registry.hostEntry(f.key)!, artifactPath: other });
    expect(await service.reconcile(f.registry.hostEntry(f.key)!)).toMatchObject({ facts: { owner: { value: "held" },
      turn: { value: { state: "closed" } } } });
    f.release();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    // A predecessor could persist determined transcript facts for the wrong path.
    storeQuietObservation(f.registry, f.key, f.conversationId);
    expect(f.report().completed).toBe(0);
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate needs the full cursor of a refused idle observation", async mode => {
  const f = handoffFixture(mode, { eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 3, true);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, status: "completed", turnId: "observed-turn" });
    writeTranscript(f.artifactPath, ["task_started", "task_complete"].map(type => ({
      type: "event_msg", timestamp: fenceStartedAt, payload: { type, turn_id: "observed-turn" },
    })));
    const entry = f.registry.hostEntry(f.key)!;
    await expect(service.reconcile(entry)).rejects.toBeInstanceOf(RuntimeSessionFenceError);
    expect(readAgentProjection(f.registry, subjectId(entry))).toMatchObject({ pendingPublication: true,
      facts: { turn: { determined: true, value: { state: "closed" }, evidence: { ref: "seq:3" } } } });
    f.release();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    // A prior-version projection stores the cursor on the turn alone.
    f.registry.agentStateWrite(file => { delete file.agentStates[subjectId(entry)]!.observedEventCursor; });
    expect(f.report().completed).toBe(0);
    // Reconciliation without a held writer no longer has a positioned turn.
    const afterRelease = await service.reconcile(f.registry.hostEntry(f.key)!);
    expect(afterRelease).toMatchObject({ observedEventCursor: 3, facts: { owner: { value: "absent" } } });
    f.ledger.append(f.key.sessionId, { kind: "session-status", status: "idle", seq: 2 });
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { kind: "session-status", status: "idle", seq: 3 });
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate waits for a released Claude subject's background completion", async mode => {
  const f = handoffFixture(mode, { kind: "claude-broker", eventCursor: 1 }, observedOwner);
  const service = idleObserver(f, 1);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "claude-broker",
      writerClaim: `${observedOwner}:3` });
    publishNative(f, { kind: "turn-ended", seq: 1, status: "completed", turnId: "foreground" });
    const transcript = currentClaudeRecords();
    const output = transcript.open.find(row => row.uuid === "output-0")!;
    output.toolUseResult = { backgroundTaskId: "fixture-background" };
    writeTranscript(f.artifactPath, [...transcript.open, ...transcript.close].map(row => ({ ...row, timestamp: fenceStartedAt })));
    const observe = () => service.reconcile(f.registry.hostEntry(f.key)!);
    expect(await observe()).toMatchObject({ facts: { turn: { determined: true, value: { state: "closed" } },
      attention: { determined: true, value: [] },
      obligations: { determined: true, value: ["background:background task fixture-background"] } } });
    f.release();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    const notice = (id: string, status = "completed") => {
      const prompt = `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>`;
      return { type: "attachment", attachment: { type: "queued_command", prompt } };
    };
    // Replace the history at the bound path. The foreground is still closed,
    // but the new fold has neither a start nor a disposition for the command.
    const replacement = currentClaudeRecords();
    writeTranscript(f.artifactPath, [...replacement.open, ...replacement.close].map(row => ({ ...row, timestamp: fenceStartedAt })));
    expect(await observe()).toMatchObject({ facts: { obligations: { value: ["background:background task fixture-background"] } } });
    expect(f.report().completed).toBe(0);
    writeTranscript(f.artifactPath, [notice("other-task"), notice("fixture-background", "running")], true);
    expect(await observe()).toMatchObject({ facts: { obligations: { determined: true, value: ["background:background task fixture-background"] } } });
    expect(f.report().completed).toBe(0);
    writeTranscript(f.artifactPath, [notice("fixture-background")], true);
    expect(f.report().completed).toBe(0);
    service.ports.backgroundWork = async () => ({ state: "unreadable", reason: "incomplete coverage" });
    expect(await observe()).toMatchObject({ facts: { obligations: { determined: false } } });
    expect(f.report().completed).toBe(0);
    delete service.ports.backgroundWork;
    expect(await observe()).toMatchObject({ facts: { obligations: { determined: true, value: [] } } });
    expect(f.report().completed).toBe(1);
  } finally { service.stop(); f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate needs a readable observation for the fenced subject", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    expect(f.report().completed).toBe(1);
    writeTranscript(f.artifactPath, [{ type: "event_msg", payload: { type: "task_started", turn_id: "new-work" } }]);
    expect(f.report().completed).toBe(0);
    storeQuietObservation(f.registry, f.key, f.conversationId);
    expect(f.report().completed).toBe(1);
    const subject = subjectId(f.registry.hostEntry(f.key)!);
    f.registry.agentStateWrite(file => { delete file.agentStates[subject]; });
    expect(f.report().completed).toBe(0);
    f.adopt();
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate keeps a legacy reconciliation with no native boundary unresolved", async mode => {
  const f = handoffFixture(mode);
  const turnId = "legacy-observed-turn";
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    const writer = { writerClaim: `${incumbent}:3`, host: "hosted", turn: "running", activeTurnId: turnId };
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const end = { kind: "turn-ended", seq: 2, turnId, status: "completed" } as const;
    f.ledger.append(f.key.sessionId, { kind: "session-status", seq: 1, status: "idle" });
    const queuedHealth = () => publishSession(f.journal, f.conversationId, f.key.sessionId, writer,
      `structured-host:${f.hostKey}:3:1:active:${turnId}:`);
    f.ledger.append(f.key.sessionId, end);
    const reconcile = (revision: number, nativeCursor?: number) => f.journal.append({
      scope: { type: "session", id: f.conversationId }, kind: "session-status",
      producer: { kind: "viewer", eventKey: `agent-state:legacy-observation:${revision}` },
      payload: { ...writer, sessionKey: f.key, reconciliationRevision: revision, ...(nativeCursor !== undefined && { nativeCursor }) },
    });
    reconcile(7);
    queuedHealth();
    f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, end)!);
    f.release();
    expect(f.report()).toEqual({ completed: 0, total: 1 });
    f.journal.compact(1);
    f.reopenJournal();
    expect(f.report().completed).toBe(0);
    reconcile(6, 1); // A delayed positioned observation for the same subject.
    publishNative(f, { ...end, seq: 3 });
    expect(f.report().completed).toBe(0);
    reconcile(8, 3);
    f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, { ...end, seq: 4 })!);
    expect(f.report().completed).toBe(0);
    f.ledger.append(f.key.sessionId, { ...end, seq: 4 });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

for (const source of ["copilot-acp", "antigravity-acp", "legacy-antigravity"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate retains incomplete ${source} ledger coverage after pruning`, async mode => {
    const kind = source === "legacy-antigravity" ? "antigravity-acp" : source;
    const f = handoffFixture(mode, { kind, eventCursor: 1 });
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: kind });
      const idle = { kind: "session-status", status: "idle" } as const;
      f.ledger.append(f.key.sessionId, { ...idle, seq: 1 });
      f.release();
      expect(f.report()).toEqual({ completed: 1, total: 1 });

      const limits = { kind: "limits", seq: 3, snapshot: {} } as const;
      const projection = projectEngineHostEvent(f.conversationId, f.hostKey, limits)!;
      expect(projection.producer?.kind).toBe(kind);
      if (source === "legacy-antigravity") {
        const old = f.journal.append({ ...projection, producer: { ...projection.producer!, kind: "claude-broker" } });
        expect(f.report().completed).toBe(0);
        expect(f.journal.producerCursor(kind, `engine-host:${f.hostKey}:`)).toBe(3);
        expect(f.journal.append(projection).eventId).toBe(old.eventId);
      } else {
        f.journal.append(projection);
      }
      expect(f.report().completed).toBe(0);
      // Move the compaction anchor past the receipt, leaving only this status.
      publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: kind });
      f.journal.compact(1);
      expect(f.report().completed).toBe(0);
      f.journal.maintainProducerReceipts();
      expect(f.journal.producerCursor(kind, `engine-host:${f.hostKey}:`)).toBe(0);
      expect(f.report().completed).toBe(0);
      f.ledger.append(f.key.sessionId, { ...idle, seq: 2 });
      expect(f.report().completed).toBe(0);
      f.ledger.append(f.key.sessionId, limits);
      expect(f.report().completed).toBe(1);
    } finally { f.close(); }
  });
}

// Stored layout from the predecessor. Its turn projector stamped an end
// projected after reconciliation even when that end predated the observation.
// Its receipt sweep expired ACP keys without a handoff_native_cursors table.
function restorePredecessorCheckpoint(f: ReturnType<typeof handoffFixture>, cursor: number,
  turns: { id: string; cursor: number; needsProjection: boolean; projectedEnd: number }[]) {
  const db = new Database(path.join(f.directory, "runtime-events.sqlite"));
  try {
    db.transaction(() => {
      const work = [{ ...f.key, cursor, turns }];
      db.query(`UPDATE entities SET state_json=json_set(json_remove(state_json,'$.handoffWriterWorkV2'),
        '$.handoffWriterWork',json(?)) WHERE kind='session' AND id=?`).run(JSON.stringify(work), f.conversationId);
      const stored = db.query<{ state_json: string }, [string]>("SELECT state_json FROM entities WHERE kind='session' AND id=?")
        .get(f.conversationId);
      const session = JSON.parse(stored!.state_json);
      expect(session.handoffWriterWork).toEqual(work);
      expect(session).not.toHaveProperty("handoffWriterWorkV2");
      db.exec("DROP TABLE handoff_native_cursors");
    })();
  } finally { db.close(); }
}

for (const compacted of [false, true]) {
  test.each(["off", "sqlite"] as const)(`the %s gate reopens a ${compacted ? "compacted" : "complete"} predecessor writer checkpoint`, async mode => {
    const f = handoffFixture(mode);
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      const turnId = "predecessor-observed";
      const end = { kind: "turn-ended", seq: 1, turnId, status: "completed" } as const;
      f.ledger.append(f.key.sessionId, end);
      const writer = { sessionKey: f.key, writerClaim: `${incumbent}:3`, host: "hosted", turn: "running", activeTurnId: turnId };
      const scope = { type: "session" as const, id: f.conversationId };
      publishSession(f.journal, f.conversationId, f.key.sessionId);
      f.journal.append({ scope, kind: "session-status", producer: { kind: "viewer", eventKey: "agent-state:prior:1" },
        payload: { ...writer, reconciliationRevision: 1 } });
      f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, end)!);
      f.release();
      if (compacted) f.journal.compact(1);
      restorePredecessorCheckpoint(f, 1, [{ id: turnId, cursor: 0, projectedEnd: 1, needsProjection: false }]);
      expect(f.report()).toEqual({ completed: 0, total: 1 });
      f.reopenJournal();
      expect(f.report().completed).toBe(0);
      f.journal.append({ scope, kind: "session-status", producer: { kind: "viewer", eventKey: "agent-state:prior:2" },
        payload: { ...writer, nativeCursor: 1, reconciliationRevision: 2 } });
      publishNative(f, { ...end, seq: 2 });
      f.journal.compact(1);
      f.reopenJournal();
      expect(f.report().completed).toBe(compacted ? 0 : 1);
      f.adopt();
      expect(f.report().completed).toBe(1);
    } finally { f.close(); }
  });
}

for (const kind of ["copilot-acp", "antigravity-acp"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate reopens a predecessor journal with pruned ${kind} receipts`, async mode => {
    const f = handoffFixture(mode, { kind, eventCursor: 1 });
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      const status = () => publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: kind });
      status();
      f.ledger.append(f.key.sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const limits = projectEngineHostEvent(f.conversationId, f.hostKey, { kind: "limits", seq: 3, snapshot: {} })!;
      f.journal.append({ ...limits, producer: { ...limits.producer!, kind: kind === "antigravity-acp" ? "claude-broker" : kind } });
      status();
      f.release();
      f.journal.compact(1);
      f.journal.maintainProducerReceipts();
      expect(f.journal.producerCursor(kind, `engine-host:${f.hostKey}:`)).toBe(0);
      restorePredecessorCheckpoint(f, 0, []);
      expect(f.report()).toEqual({ completed: 0, total: 1 });
      f.reopenJournal(); // Creating the cursor table cannot attest its missing prefix.
      status();
      f.journal.compact(1);
      expect(f.report().completed).toBe(0);
      f.adopt();
      expect(f.report().completed).toBe(1);
    } finally { f.close(); }
  });
}

test.each(["off", "sqlite"] as const)("the %s gate recovers legacy writer evidence only from a complete scope", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    const turnId = "older-turn";
    publishSession(f.journal, f.conversationId, f.key.sessionId, {
      writerClaim: `${incumbent}:3`, turn: "running", activeTurnId: turnId,
    }, `structured-host:${f.hostKey}:3:1:active:${turnId}:`);
    publishNative(f, { kind: "turn-ended", seq: 1, turnId, status: "completed" });
    const db = new Database(path.join(f.directory, "runtime-events.sqlite"));
    try {
      db.query("UPDATE entities SET state_json=json_remove(state_json,'$.handoffWriterWorkV2') WHERE kind='session' AND id=?")
        .run(f.conversationId);
    } finally { db.close(); }
    f.release();
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.ledger.append(f.key.sessionId, { kind: "turn-ended", seq: 2, turnId, status: "completed" });
    expect(f.report().completed).toBe(1);
    f.journal.compact(1);
    f.journal.maintainProducerReceipts();
    expect(f.report().completed).toBe(0);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate carries an unresolved writer turn across generation replacement", async mode => {
  const f = handoffFixture(mode);
  const prior = { engine: "codex" as const, sessionId: "earlier-writer" };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    const row = host(101);
    f.registry.upsert({ ...row, key: prior, artifactPath: path.join(f.directory, "prior.jsonl"),
      cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost, eventCursor: 1 } });
    storePriorGeneration(f.registry, prior, f.conversationId);
    const turnId = "predecessor-turn";
    publishSession(f.journal, f.conversationId, prior.sessionId, {
      writerClaim: `${incumbent}:3`, turn: "running", activeTurnId: turnId,
    }, `structured-host:codex:${prior.sessionId}:3:0:active:${turnId}:`);
    publishNative(f, { seq: 1, kind: "turn-ended", status: "completed", turnId: "unrelated" }, prior);
    expect(f.registry.terminateStructuredHost(prior, identity(101))).toBe(true);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.journal.compact(1);
    f.journal.maintainProducerReceipts();
    publishNative(f, { seq: 1, kind: "turn-ended", status: "completed", turnId });
    expect(f.report().completed).toBe(0);
    f.ledger.append(prior.sessionId, { seq: 2, kind: "turn-ended", status: "completed", turnId });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate requires ledger coverage through an idle writer's health cursor", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { writerClaim: `${incumbent}:3` },
      `structured-launch:fixture:structured-host:${f.hostKey}:3:2:idle:idle::1`);
    f.release();
    const idle = { kind: "session-status", status: "idle" } as const;
    f.ledger.append(f.key.sessionId, { ...idle, seq: 1 });
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.ledger.append(f.key.sessionId, { ...idle, seq: 2 });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate follows producer ownership through replacement of a session projection", async mode => {
  const f = handoffFixture(mode);
  const prior = { engine: "codex" as const, sessionId: "retired-producer" };
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, prior.sessionId);
    const row = host(101);
    f.registry.upsert({ ...row, key: prior, artifactPath: path.join(f.directory, "prior.jsonl"),
      cwd: "", accountId: null, host: null, structuredHost: { ...row.structuredHost, pendingAttention: ["waiting-question"], eventCursor: 1 } });
    storePriorGeneration(f.registry, prior, f.conversationId);
    publishNative(f, { seq: 1, kind: "turn-ended", status: "completed", turnId: "prior-turn" }, prior);
    expect(f.registry.terminateStructuredHost(prior, identity(101))).toBe(true);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    f.release();
    f.journal.compact(1);
    expect(f.journal.readSession({ conversationId: f.conversationId })?.sessionKey).toEqual(f.key);
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.ledger.append(f.key.sessionId, { kind: "attention-resolved", seq: 1, id: "waiting-question", resolution: "answered" });
    f.ledger.append(prior.sessionId, { kind: "attention-resolved", seq: 2, id: "other", resolution: "answered" });
    expect(f.report().completed).toBe(0);
    f.ledger.append(prior.sessionId, { kind: "attention-resolved", seq: 3, id: "waiting-question", resolution: "answered" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate waits for a ready terminal voice delivery before its first progress record", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    publishNative(f, { kind: "voice-transcript", seq: 1, realtimeSessionId: "fixture-call", segmentId: "utterance",
      role: "user", text: "Read the result", final: true });
    publishNative(f, { kind: "item", seq: 2, turnId: "spoken", phase: "completed",
      item: { id: "response", type: "agentMessage", text: "The result is ready." } });
    const end = { kind: "turn-ended", seq: 3, turnId: "spoken", status: "completed" } as const;
    f.ledger.append(f.key.sessionId, end);
    f.release();
    const delivery = () => f.journal.readSession({ conversationId: f.conversationId })!.voiceDeliveries![0]!;
    expect(delivery().ready).toBe(false);
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    f.journal.append(projectEngineHostEvent(f.conversationId, f.hostKey, end)!);
    expect(delivery().ready).toBe(true);
    expect(f.report().completed).toBe(0);
    const ack = { kind: "realtime-delivery-acknowledged" as const, deliveryId: delivery().deliveryId,
      digest: createHash("sha256").update(JSON.stringify(delivery().responses)).digest("hex") };
    publishNative(f, { ...ack, seq: 4, deliveryId: "other-response" });
    expect(f.report().completed).toBe(0);
    publishNative(f, { ...ack, seq: 5 });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate binds terminal voice acknowledgement to the final response body", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const turnId = "spoken";
    publishNative(f, { kind: "voice-transcript", seq: 1, realtimeSessionId: "fixture-call", segmentId: "utterance",
      role: "user", text: "Read the result", final: true });
    const item = (seq: number, text: string) => publishNative(f, { kind: "item", seq, turnId, phase: "completed",
      item: { id: "response", type: "agentMessage", text } });
    const receipt = () => {
      const delivery = f.journal.readSession({ conversationId: f.conversationId })!.voiceDeliveries![0]!;
      return { deliveryId: delivery.deliveryId, digest: createHash("sha256").update(JSON.stringify(delivery.responses)).digest("hex") };
    };
    publishNative(f, { kind: "turn-started", seq: 2, turnId });
    item(3, "First version.");
    const old = receipt();
    publishNative(f, { kind: "turn-started", seq: 4, turnId });
    item(5, "Final version.");
    const final = receipt();
    expect(final.deliveryId).toBe(old.deliveryId);
    expect(final.digest).not.toBe(old.digest);
    publishNative(f, { kind: "turn-ended", seq: 6, status: "completed", turnId });
    f.release();
    publishNative(f, { kind: "realtime-delivery-progress", seq: 7, ...old, responseIndex: 0, offset: 4 });
    publishNative(f, { kind: "realtime-delivery-acknowledged", seq: 8, ...old });
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    publishNative(f, { kind: "realtime-delivery-acknowledged", seq: 9, ...final });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate requires the outcome of the identified native approval review", async mode => {
  const f = handoffFixture(mode);
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId);
    const review = (seq: number, phase: "started" | "completed", id: string, turnId = "review-turn") =>
      publishNative(f, { seq, kind: "item", turnId, phase, item: { type: "autoApprovalReview", id } });
    review(1, "started", "approval");
    f.release();
    expect(f.report()).toEqual({ total: 1, completed: 0 });
    review(2, "completed", "other");
    review(3, "completed", "approval", "other-turn");
    expect(f.report().completed).toBe(0);
    review(4, "completed", "approval");
    expect(f.report().completed).toBe(1);
    review(5, "started", "another-approval");
    publishNative(f, { kind: "turn-ended", seq: 6, turnId: "other-turn", status: "interrupted" });
    expect(f.report().completed).toBe(0);
    publishNative(f, { kind: "turn-ended", seq: 7, turnId: "review-turn", status: "interrupted" });
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

test.each(["off", "sqlite"] as const)("the %s gate settles a Claude provider retry after a verified checkpoint and its turn end", async mode => {
  const f = handoffFixture(mode, { kind: "claude-broker", activeTurnRef: "retrying", eventCursor: 1,
    providerRetry: { at: fenceStartedAt, retryAt: fenceStartedAt, status: 503, error: "provider unavailable" } });
  try {
    await initializeRecipientInterruptionIndex(f.cutDirectory);
    publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "claude-broker" });
    const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
    const append = f.ledger.append.bind(f.ledger, f.key.sessionId);
    append({ kind: "turn-started", seq: 1, turnId: "retrying" });
    expect(f.report("dead").completed).toBe(0);
    append({ kind: "turn-ended", seq: 2, turnId: "another", status: "completed" });
    expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, providerRetry: null, activeTurnRef: null, eventCursor: 2 },
      "idle", incumbent, 3)).toBeTruthy();
    expect(f.report("dead")).toEqual({ total: 1, completed: 0 });
    append({ kind: "turn-ended", seq: 3, turnId: "retrying", status: "completed" });
    expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, providerRetry: null, activeTurnRef: null, eventCursor: 3 },
      "idle", incumbent, 3)).toBeTruthy();
    f.release();
    expect(f.report().completed).toBe(1);
  } finally { f.close(); }
});

for (const unknown of ["turn", "attention"] as const) {
  test.each(["off", "sqlite"] as const)(`the %s gate retains unknown ${unknown} evidence during a provider retry`, async mode => {
    const f = handoffFixture(mode, { kind: "claude-broker", activeTurnRef: unknown === "turn" ? null : "retrying",
      attentionVerified: unknown !== "attention", eventCursor: 1,
      providerRetry: { at: fenceStartedAt, retryAt: fenceStartedAt, status: 503, error: null } });
    try {
      await initializeRecipientInterruptionIndex(f.cutDirectory);
      publishSession(f.journal, f.conversationId, f.key.sessionId, { sessionKey: f.key, hostKind: "claude-broker" });
      publishNative(f, { kind: "turn-started", seq: 1, turnId: "retrying" });
      publishNative(f, { kind: "turn-ended", seq: 2, turnId: "retrying", status: "completed" });
      const columns = f.registry.readOnlySnapshot().entries[f.hostKey]!.structuredHost!;
      expect(f.registry.setStructuredHostClaimed(f.key, { ...columns, providerRetry: null, attentionVerified: true,
        activeTurnRef: null, eventCursor: 2 }, "idle", incumbent, 3)).toBeTruthy();
      f.release();
      expect(f.report()).toEqual({ total: 1, completed: 0 });
    } finally { f.close(); }
  });
}
