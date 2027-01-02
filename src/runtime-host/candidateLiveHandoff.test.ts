import { expect, spyOn, test } from "bun:test";
import net from "node:net";
import * as replayWitness from "@/lib/runtime/handoffReplayWitness";
import * as registryWitness from "./markerNativeSettlement";
import { artifactKey } from "./deploymentArtifacts";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity, processIdentityStatus, systemBootEpoch } from "@/lib/processIdentity";
import { addStructuredRestartConversation, runtimeJournalClient, activeSeat } from "@/lib/runtime/startupRecipient.fixture";
import { adoptStructuredHostsAtStartup } from "@/lib/runtime/startup";
import { bindStructuredDeliveryQueue, registrySessionProjection } from "@/lib/runtime/structuredDeliveryController";
import { FakeEngineHost } from "@/lib/runtime/fixtures/fakeEngineHost";
import { createHash } from "node:crypto";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { FileRuntimeEventStore } from "@/lib/runtime/eventStore";
import { initializeRecipientInterruptionIndex, recipientInterruptionObligationStore, RecipientInterruptionEvidenceError, type InterruptionObligationInput } from "@/lib/runtime/interruptionObligations";
import * as progressModule from "@/lib/runtime/deliveryProgress";
import { DeliveryProgressStore } from "@/lib/runtime/deliveryProgress";
import { HandoffQueue } from "@/lib/runtime/handoffQueue";
import { SqliteHandoffQueueStore } from "@/lib/runtime/handoffQueueStore";
import { evaluateAgentState, fact, type AgentFacts } from "@/lib/agentState/model";
import { subjectId, entryRevision } from "@/lib/agentState/store";
import { fileSignature, transcriptArtifactId } from "@/lib/agentState/transcript";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { RuntimeJournal } from "./journal";
import { closeMarkerWitness, openMarkerWitness } from "./markerWitness";
import { ViewerDeploymentCoordinator } from "./deployment";
import { HostCommandViewerDeploymentAdapter } from "./deploymentAdapter";
import { FakeDeploymentAdapter } from "./fixtures/fakeDeploymentAdapter";
import { readMarkerFenceObservations, settledMarkerKeys } from "./historicalMarkerScope";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { AgentRegistry, normalizeRegistry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { migrateWaitingFormRefsInWorker } from "@/lib/state/durability";
import { stateLockDeferral } from "@/lib/state/lockWait";
import { completeViewerRuntimeActivation } from "@/lib/viewerInstrumentation";
import { markHotStateActivationReady, markViewerReleaseReady, type HotStateAuthority } from "@/lib/state/hotStateAuthority";
import { awaitPromotedHandoff, retiredHandoffHosts, candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffBlockingHosts, candidateHandoffCensus, candidateHandoffMarkers, handoffProcessStatus, observeHistoricalDeaths, readyActivation, readCandidateHandoffRows } from "./candidateLiveHandoff";

// Registry fixtures carry only the fields a test needs; the census reads them as host rows.
const asRows = (entries: [string, unknown][]) => new Map(entries) as unknown as Parameters<typeof candidateHandoffAtFence>[1];

test.each([false, true])("only a live successor beyond the fenced epoch completes handoff (SQLite %s)", sqlite => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-handoff-"));
  const db = sqlite ? new Database(path.join(directory, "agent-registry.sqlite")) : null;
  const entries: Record<string, unknown> = {};
  try {
    db?.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
    const upsert = db?.query("INSERT OR REPLACE INTO registry_hot_rows VALUES ('entries', ?, ?)");
    const put = (key: string, claimEpoch: number, claimOwner: string | null, pid: number, marker?: number) => {
      const row = {
        claimEpoch, claimOwner, status: "idle", pendingAction: marker === undefined ? null : "handoff",
        structuredHost: { writerClaimEpoch: claimEpoch, process: { pid, startIdentity: "fixture-start", bootEpoch: "fixture-boot" },
          releaseHandoffClaimEpoch: marker },
      };
      if (upsert) upsert.run(key, JSON.stringify(row));
      else {
        entries[key] = row;
        fs.writeFileSync(path.join(directory, "agent-registry.json"), JSON.stringify({ entries }));
      }
    };
    put("first", 3, "previous", 10);
    put("ended", 7, "previous", 11);
    const read = () => readCandidateHandoffRows(directory, sqlite, { purpose: "census" });
    const initial = candidateHandoffCensus(read(), row => row.pid === 10 ? "alive" : "dead");
    expect(initial).toEqual({ first: 3 });
    expect(() => candidateHandoffCensus(read(), () => "unverified")).toThrow("could not be verified");
    put("joined", 1, null, 12);
    put("first", 2, null, 10, 4);
    put("ended", 7, null, 11, 7);
    const census = candidateHandoffAtFence({ hosts: initial, pendingMarkers: {} }, read(), row => row.pid === 11 ? "dead" : "alive");
    expect(census).toEqual({ hosts: { first: 4, joined: 1 }, pendingMarkers: { ended: 7 }, markerKeys: { first: 4 } });
    const verifyRows = () => readCandidateHandoffRows(directory, sqlite, { purpose: "adoption" });
    const owns = (owner: string, process: { pid: number }) => owner === "successor" && process.pid !== 11;
    const report = () => candidateHandoffAdopted({ ...census.hosts, ...census.pendingMarkers }, verifyRows(), owns);
    expect(report()).toEqual({ total: 3, completed: 0 });
    put("another", 2, "successor", 14);
    put("first", 4, "successor", 10);
    expect(report()).toEqual({ total: 3, completed: 0 });
    put("first", 5, "successor", 10);
    put("joined", 2, "previous", 12);
    expect(report()).toEqual({ total: 3, completed: 1 });
    put("joined", 2, "successor", 12);
    put("ended", 8, "successor", 11);
    expect(report()).toEqual({ total: 3, completed: 2 });
    put("ended", 8, "successor", 13, 7);
    expect(report()).toEqual({ total: 3, completed: 2 });
    put("ended", 8, "successor", 13);
    expect(report()).toEqual({ total: 3, completed: 3 });
  } finally { db?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test.each(["sqlite", "off"] as const)("adoption sees a claim released just before reading host rows (%s)", sqliteMode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-release-"));
  const writer = new AgentRegistry(path.join(directory, "agent-registry.json"), () => true, undefined, { sqliteMode });
  const key = { engine: "codex" as const, sessionId: "fenced-writer" };
  const owner = 'structured-host:{"pid":16,"startIdentity":"fixture-owner"}';
  const sqlite = sqliteMode === "sqlite";
  try {
    writer.upsert({
      key, artifactPath: path.join(directory, "fenced-writer.jsonl"), cwd: directory, accountId: null,
      host: null, status: "idle", claimOwner: owner, claimEpoch: 4, pendingAction: null,
      structuredHost: {
        kind: "codex-app-server", endpoint: "stdio:fixture", process: { pid: 17, startIdentity: "fixture-process" },
        writerClaimEpoch: 4, eventCursor: 0, protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: [],
      },
    });
    const report = () => candidateHandoffAdopted(
      { [sessionKeyId(key)]: 3 }, readCandidateHandoffRows(directory, sqlite, { purpose: "adoption" }),
      (claimOwner, process) => claimOwner === owner && process.pid === 17,
    );
    expect(report()).toEqual({ total: 1, completed: 1 });
    const release = () => expect(writer.releaseStructuredHostClaim(key, owner, 4)).toBe(true);
    if (sqlite) {
      // Commit on the WAL writer after schema discovery, before the reader selects the host.
      const query = Database.prototype.query;
      const reads = spyOn(Database.prototype, "query");
      try {
        reads.mockImplementation(function (this: Database, sql: string) {
          if (sql.includes("FROM registry_hot_rows")) {
            reads.mockRestore();
            release();
          }
          return query.call(this, sql);
        } as typeof query);
        expect(report()).toEqual({ total: 1, completed: 0 });
      } finally { reads.mockRestore(); }
    } else {
      release();
      expect(report()).toEqual({ total: 1, completed: 0 });
    }
  } finally { writer.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test.each(["registry_hot_rows", "registry_rows"])("adoption decodes all SQL-eligible rows in %s", table => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-adoption-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec(`CREATE TABLE ${table} (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)`);
    const put = db.query(`INSERT OR REPLACE INTO ${table} VALUES ('entries', ?, ?)`);
    const successor = JSON.stringify({
      status: "idle", claimEpoch: 4, claimOwner: "successor", pendingAction: null,
      structuredHost: { writerClaimEpoch: 4, process: { pid: 17, startIdentity: "fixture-start", bootEpoch: "fixture-boot" } },
    });
    const report = () => candidateHandoffAdopted(
      { fenced: 3 }, readCandidateHandoffRows(directory, true, { purpose: "adoption" }),
      (owner, process) => owner === "successor" && process.pid === 17,
    );
    // SQLite checks the first status member. JSON.parse keeps the last one.
    put.run("fenced", '{"status":"dead",' + successor.slice(1));
    expect(report()).toEqual({ total: 1, completed: 0 });
    put.run("fenced", successor);
    expect(report()).toEqual({ total: 1, completed: 1 });

    // SQLite versions accepting a trailing comma still select this unfenced row.
    put.run("other", successor.slice(0, -1) + ",}");
    expect(report).toThrow();
    put.run("other", successor);
    expect(report()).toEqual({ total: 1, completed: 1 });

    // The broader fence census also decodes status-eligible rows without a PID.
    put.run("other", '{"status":"starting","structuredHost":{},}');
    const census = () => candidateHandoffCensus(readCandidateHandoffRows(directory, true, { purpose: "census" }), () => "alive");
    expect(census).toThrow();
    put.run("other", '{"status":"starting","structuredHost":{}}');
    expect(census()).toEqual({ fenced: 4 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("cold rows can raise the fence epoch and only hot claims can complete adoption", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-cold-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec(`CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT, value_json TEXT);
      CREATE TABLE cold_rows AS SELECT * FROM registry_hot_rows;
      CREATE VIEW registry_records AS SELECT * FROM registry_hot_rows UNION ALL SELECT * FROM cold_rows`);
    const key = "cold-fixture";
    db.query("INSERT INTO cold_rows VALUES ('entries', ?, ?)").run(key, JSON.stringify({
      status: "idle", claimOwner: "successor", claimEpoch: 7, pendingAction: null,
      structuredHost: { writerClaimEpoch: 7, process: { pid: 17, startIdentity: "fixture-start", bootEpoch: "fixture-boot" } },
    }));
    const expected = candidateHandoffAtFence({ hosts: { [key]: 3 }, pendingMarkers: {} }, readCandidateHandoffRows(directory, true, { purpose: "census", includeCold: [key] }), () => "alive");
    expect(expected.hosts[key]).toBe(7);
    const report = () => candidateHandoffAdopted({ [key]: 3 }, readCandidateHandoffRows(directory, true, { purpose: "adoption" }), () => true);
    expect(report()).toEqual({ total: 1, completed: 0 });
    db.exec("INSERT INTO registry_hot_rows SELECT * FROM cold_rows");
    expect(report()).toEqual({ total: 1, completed: 1 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("only the matching retirement boundary adds processless hosts to the promotion census", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-retirement-"));
  const owner = { pid: 12, startIdentity: "fixture-start", bootEpoch: "fixture-boot" };
  const fence: HotStateAuthority = {
    mode: "fencing", schemaVersion: 1, epoch: 5, updatedAt: "2026-01-01T00:00:00Z", releaseRevision: "a".repeat(40),
    activationOwner: owner, checkpoint: { acknowledgedAt: "2026-01-01T00:00:01Z", revisions: { flows: 0, pipelines: 0, pipelinesArchive: 0, workflows: 0 } },
  };
  const host = { key: { engine: "codex", sessionId: "released" }, claimOwner: `structured-host:${JSON.stringify(owner)}`, process: null, claimEpoch: 7 };
  const report = { version: 1, epoch: fence.epoch, revision: fence.releaseRevision, activationOwner: owner, hosts: [host], deliveries: [], launches: [] };
  const filename = path.join(directory, "deployments", "retirement-5.json");
  try {
    fs.mkdirSync(path.dirname(filename));
    expect(retiredHandoffHosts(directory, fence)).toEqual({});
    fs.writeFileSync(filename, JSON.stringify(report));
    const released = retiredHandoffHosts(directory, fence);
    const before = { hosts: {}, pendingMarkers: { "codex:released": 6, "codex:old": 2, "codex:pending": 4 } };
    const census = candidateHandoffAtFence(before, new Map(), () => "dead", released);
    expect(census).toEqual({ hosts: { "codex:released": 7 }, pendingMarkers: { "codex:old": 2, "codex:pending": 4 }, markerKeys: { "codex:released": 6 } });
    for (const mismatch of [{ epoch: 4 }, { revision: "b".repeat(40) }, { activationOwner: { ...owner, bootEpoch: "older" } },
      { hosts: [{ ...host, claimOwner: "other" }] }, { hosts: [{ ...host, claimEpoch: -1 }] }]) {
      fs.writeFileSync(filename, JSON.stringify({ ...report, ...mismatch }));
      expect(() => retiredHandoffHosts(directory, fence)).toThrow();
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("ownerless dead markers settle and a missing incumbent obligation stays in the census", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-markers-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
    const put = db.query("INSERT INTO registry_hot_rows VALUES ('entries', ?, ?)");
    for (const [key, turn] of [["old-quiet", null], ["old-busy", "owed-turn"]] as const) {
      put.run(key, JSON.stringify({ status: "dead", pendingAction: "handoff", claimEpoch: 3, claimOwner: null,
        structuredHost: { process: null, activeTurnRef: turn, releaseHandoffClaimEpoch: 2 } }));
    }
    put.run("spawn", JSON.stringify({ status: "dead", pendingAction: "spawn", claimEpoch: 5, claimOwner: "incumbent" }));
    const read = () => readCandidateHandoffRows(directory, true, { purpose: "census", claimOwner: "incumbent" });
    const initial = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, read(), () => "dead", {}, "incumbent");
    expect(initial).toEqual({ hosts: { spawn: 5 }, pendingMarkers: {}, settledMarkers: { "old-busy": 3, "old-quiet": 3 } });
    const saved = initial;
    const keys = [...Object.keys(saved.pendingMarkers), ...Object.keys(saved.settledMarkers ?? {})];
    const rows = readCandidateHandoffRows(directory, true, { purpose: "adoption", markerKeys: keys });
    expect(candidateHandoffMarkers({ ...saved.pendingMarkers, ...(saved.settledMarkers ?? {}) }, rows, () => false, () => "dead", new Set()))
      .toEqual({ total: 2, completed: 2, blockingKeys: [] });
    expect(candidateHandoffAtFence(saved, read(), () => "dead")).toEqual(initial);
    db.exec("DELETE FROM registry_hot_rows");
    const fenced = candidateHandoffAtFence(initial, read(), () => "dead");
    expect(fenced).toEqual(initial);
    expect(candidateHandoffAdopted(fenced.hosts, read(), () => true)).toEqual({ total: 1, completed: 0 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("settling a dead registry marker leaves a held delivery recorded", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-delivery-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const artifact = path.join(directory, "historical.jsonl");
    const conversation = registry.ensureConversation("codex", artifact, "default");
    const key = { engine: "codex" as const, sessionId: conversation.generations.at(-1)!.id };
    registry.upsert({ key, artifactPath: artifact, cwd: directory, accountId: null, host: null, status: "dead",
      pendingAction: "handoff", claimOwner: null, claimEpoch: 4, hostExitProcess: { pid: 31, startIdentity: "previous", bootEpoch: "test-boot" },
      structuredHost: null });
    registry.setConversationMigration(conversation.id, {
      intentId: "delivery-hold", phase: "requested", targetId: "next", revision: 1,
      error: null, sourceGenerationId: key.sessionId, updatedAt: "2026-01-01T00:00:00Z",
    });
    const reader = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
      readOnly: true, normalize: normalizeRegistry, initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
    });
    try {
      const inventory = () => reader.retirementEvidence("structured-host:incumbent");
      const fence = () => candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} },
        readCandidateHandoffRows(directory, true, { purpose: "census", includeCold: [sessionKeyId(key)] }), () => "dead");
      const before = inventory();
      expect(before).toEqual({ hosts: [], deliveries: [], launches: [] });
      expect(fence().pendingMarkers).toEqual({});
      const held = registry.holdDelivery(conversation.id, "fixture message", "fixture-reservation");
      expect(registry.snapshot().heldDeliveries[held.id]?.state).toBe("held");
      expect(inventory()).toEqual(before);
      expect(fence().pendingMarkers).toEqual({});
    } finally { reader.close(); }
  } finally { registry.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test.each([
  ["dead", "dead", 0], ["dead", "alive", 1], ["dead", "unverified", 1], ["live", "dead", 1],
] as const)("a %s marker with a %s claimant leaves %i obligation", (rowStatus, ownerStatus, required) => {
  const key = "codex:marker";
  const rows = new Map([[key, { status: rowStatus, pendingAction: "handoff" as const, claimEpoch: 7,
    claimOwner: 'structured-host:{"pid":31,"startIdentity":"fixture","bootEpoch":"fixture"}' }]]);
  const status = () => ownerStatus;
  const census = candidateHandoffAtFence({ hosts: {}, pendingMarkers: { [key]: 6 } }, rows, status);
  expect(census).toEqual({ hosts: {}, ...(required ? { pendingMarkers: { [key]: 7 } } : { pendingMarkers: {}, settledMarkers: { [key]: 7 } }) });
  expect(candidateHandoffMarkers({ [key]: 6 }, rows, () => false, status, new Set()))
    .toEqual({ total: 1, completed: 1 - required, blockingKeys: required ? [key] : [] });
});

test.each(["alive", "unverified"] as const)("a marker that settles at the fence blocks if it later acquires a %s claimant", claimantStatus => {
  const key = "codex:reclaimed-marker";
  const orphan = { status: "dead" as const, pendingAction: "handoff" as const, claimEpoch: 4, claimOwner: null,
    structuredHost: { process: null, exitProcess: null } };
  const before = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, asRows([[key, orphan]]), () => "dead");
  expect(before.settledMarkers).toEqual({ [key]: 4 });
  expect(candidateHandoffMarkers(before.settledMarkers!, asRows([[key, orphan]]), () => false, () => "dead", new Set()))
    .toMatchObject({ total: 1, completed: 1 });
  const claimed = { ...orphan, claimEpoch: 5, claimOwner: 'structured-host:{"pid":31,"startIdentity":"fixture","bootEpoch":"fixture"}' };
  const reclaimed = candidateHandoffAtFence(before, asRows([[key, claimed]]), () => claimantStatus);
  expect(reclaimed).toMatchObject({ pendingMarkers: { [key]: 5 } });
  expect(candidateHandoffMarkers(reclaimed.pendingMarkers, asRows([[key, claimed]]), () => false, () => claimantStatus, new Set()))
    .toEqual({ total: 1, completed: 0, blockingKeys: [key] });
});

test("same-boot foreign PID namespaces never settle a marker, while a colliding PID in the observer namespace can", () => {
  const observerEpoch = systemBootEpoch();
  if (!observerEpoch) throw new Error("the fixture requires a readable boot and PID namespace identity");
  const observer = /^linux:([^:]+):pidns:(.+)$/.exec(observerEpoch);
  if (!observer) throw new Error("the fixture requires a Linux PID namespace identity");
  const [, boot, observerNamespace] = observer;
  const foreignEpoch = `linux:${boot}:pidns:${observerNamespace}-foreign`;
  const recorded = { pid: 8, startIdentity: "recorded-start", bootEpoch: foreignEpoch };
  const foreign = handoffProcessStatus(recorded, () => "dead", observerEpoch);
  expect(foreign).toBe("unverified");
  const collision = handoffProcessStatus({ ...recorded, bootEpoch: observerEpoch }, () => "dead", observerEpoch);
  expect(collision).toBe("dead");
  const orphan = { status: "dead" as const, pendingAction: "handoff" as const, claimEpoch: 4, claimOwner: null,
    structuredHost: { process: recorded } };
  const key = "codex:foreign-pid";
  const fenced = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, asRows([[key, orphan]]),
    identity => handoffProcessStatus(identity, () => "dead", observerEpoch));
  expect(fenced.pendingMarkers).toEqual({ [key]: 4 });
});

test("a dead marker cannot stand in for a recorded delivery witness", () => {
  const key = "claude:witness";
  const rows = new Map([[key, { status: "dead" as const, pendingAction: "handoff" as const, claimEpoch: 4, claimOwner: null,
    hostExitProcess: { pid: 31, startIdentity: "fixture", bootEpoch: "fixture" } }]]);
  const expected = { [key]: 3 };
  const status = () => "dead" as const;
  expect(candidateHandoffMarkers(expected, rows, () => false, status, new Set()).completed).toBe(1);
  expect(candidateHandoffMarkers(expected, rows, () => false, status, new Set(), { [key]: {} }).blockingKeys).toEqual([key]);
});

test.each(["omitted", null] as const)("partial persisted process identity stays pending in census and promoted verification (%s)", token => {
  const captured = captureProcessIdentity(process.pid);
  const processRecord = token === "omitted"
    ? { pid: captured.pid, bootEpoch: captured.bootEpoch }
    : { ...captured, startIdentity: null };
  expect(processIdentityStatus(captured)).toBe("alive");
  const key = "codex:partial-identity";
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "partial-marker-identity-"));
  try {
    fs.writeFileSync(path.join(directory, "agent-registry.json"), JSON.stringify({ entries: {
      [key]: { status: "dead", pendingAction: "handoff", claimEpoch: 9, claimOwner: null,
        structuredHost: { process: processRecord } },
    } }));
    const censusRows = readCandidateHandoffRows(directory, false, { purpose: "census" });
    const fenced = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, censusRows, processIdentityStatus);
    expect(fenced).toEqual({ hosts: {}, pendingMarkers: { [key]: 9 } });
    const promotedRows = readCandidateHandoffRows(directory, false, { purpose: "adoption", markerKeys: [key] });
    expect(candidateHandoffMarkers(fenced.pendingMarkers, promotedRows, () => false, processIdentityStatus, new Set()))
      .toEqual({ total: 1, completed: 0, blockingKeys: [key] });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a marker bound to a host keeps its key for blocker diagnostics", () => {
  const key = "codex:bound-marker";
  const identity = captureProcessIdentity(globalThis.process.pid);
  const rows = asRows([[key, { status: "live", pendingAction: "handoff" as const, claimEpoch: 4, claimOwner: "incumbent",
    structuredHost: { process: identity, writerClaimEpoch: 4, releaseHandoffClaimEpoch: 3 } }]]);
  const census = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, rows, processIdentityStatus);
  expect(census).toEqual({ hosts: { [key]: 4 }, pendingMarkers: {}, markerKeys: { [key]: 4 } });
  expect(candidateHandoffMarkers(census.markerKeys!, rows, () => false, processIdentityStatus, new Set()).blockingKeys).toEqual([key]);
  expect(candidateHandoffBlockingHosts(census.hosts, rows, () => false)).toEqual([key]);
});

const readyHealth = {
  checkedAt: "2026-01-01T00:00:00Z", endpoint: "fixture", processReady: true, rootStatus: 200,
  authenticatedStatus: null, unauthorizedStatus: null, assets: [], ok: true,
};

test("handoff phases name the current blockers at the same progress count", async () => {
  const phases: string[] = [];
  let waits = 0;
  const run = awaitPromotedHandoff(async () => readyHealth, () => ({
    hosts: { total: 1, completed: 1 },
    markers: { total: 3, completed: 1, blockingKeys: waits ? ["codex:second", "claude:third"] : ["codex:first", "claude:third"] },
  }), phase => phases.push(phase), async () => {
    if (++waits === 2) throw new Error("host progress deadline");
  });
  await expect(run).rejects.toThrow("host progress deadline");
  const phase = "waiting for live-work handoff - adopted 1 of 1 - resolved 1 of 3 prior markers - blocking marker keys ";
  expect(phases).toEqual([phase + "claude:third codex:first", phase + "claude:third codex:second"]);
});

test("a settled host-bound marker stays in diagnostics while its host adoption blocks", async () => {
  const key = "codex:host-bound-orphan";
  const hostBlockers = candidateHandoffBlockingHosts({ [key]: 4 }, new Map(), () => false);
  const phases: string[] = [];
  const run = awaitPromotedHandoff(async () => readyHealth, () => ({
    hosts: { total: 1, completed: 0 }, markers: { total: 1, completed: 1, blockingKeys: hostBlockers },
  }), phase => phases.push(phase), async () => { throw new Error("blocked by host adoption"); });
  await expect(run).rejects.toThrow("blocked by host adoption");
  expect(phases).toEqual([`waiting for live-work handoff - adopted 0 of 1 - resolved 1 of 1 prior markers - blocking marker keys ${key}`]);
});

test.each(["success", "lost-health", "unreadable-neighbor", "listener-timeout"] as const)(
  "ready web and MCP probes precede a late claim and fresh complete verification (%s)", async scenario => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-wait-"));
    const db = new Database(path.join(directory, "agent-registry.sqlite"));
    const reads: boolean[] = [];
    const phases: string[] = [];
    let probes = 0;
    let waits = 0;
    try {
      db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
      const put = db.query("INSERT OR REPLACE INTO registry_hot_rows VALUES ('entries', ?, ?)");
      const claim = (key: string, ready: boolean) => put.run(key, JSON.stringify({
        claimEpoch: 3, claimOwner: "successor", pendingAction: null, status: "idle",
        structuredHost: { writerClaimEpoch: 3, process: ready ? { pid: 23, startIdentity: "fixture", bootEpoch: "fixture-boot" } : null },
      }));
      claim("listener", false);
      const run = awaitPromotedHandoff(async () => {
        probes++;
        if (probes === 2 && scenario === "unreadable-neighbor") put.run("neighbor", "{");
        return { ...readyHealth, ok: probes === 1 || scenario !== "lost-health" };
      }, poll => {
        reads.push(poll);
        const rows = readCandidateHandoffRows(directory, true, { purpose: "adoption", pollKeys: poll ? ["first", "listener"] : undefined });
        const hosts = candidateHandoffAdopted({ first: 1, listener: 2 }, rows, (owner, process) => owner === "successor" && process.pid === 23);
        return { hosts, markers: { total: 0, completed: 0 } };
      }, phase => phases.push(phase), async () => {
        if (++waits === 1) claim("first", true);
        if (waits === 2 && scenario !== "listener-timeout") claim("listener", true);
        if (waits === 3) throw new Error("host progress deadline");
      });
      if (scenario === "listener-timeout") {
        await expect(run).rejects.toThrow("host progress deadline");
        expect(probes).toBe(1);
        expect(reads).toEqual([false, true, true]);
      } else {
        const result = await run;
        expect(probes).toBe(2);
        expect(result.ok).toBe(scenario === "success");
        expect(reads).toEqual(scenario === "lost-health" ? [false, true, true] : [false, true, true, false]);
        if (scenario === "unreadable-neighbor") expect(result.localChecks?.handoff).toMatchObject({ ok: false, completed: null });
      }
      expect(phases).toHaveLength(2);
      expect(phases[1]).toContain("adopted 1 of 2");
    } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  },
);

test.each([0, 1])("a replacement activation supplies its own health and custody for %i hosts", async total => {
  const revision = "a".repeat(40);
  const ownerA = { pid: 10, startIdentity: "first", bootEpoch: "test-boot" };
  const ownerB = { ...ownerA, startIdentity: "replacement" };
  const authority: HotStateAuthority = { schemaVersion: 1, mode: "sqlite", epoch: 4, releaseRevision: revision,
    updatedAt: readyHealth.checkedAt, activationReadyAt: readyHealth.checkedAt, releaseReadyAt: readyHealth.checkedAt, activationOwner: ownerA };
  const activation = () => readyActivation(authority, revision, () => "alive");
  const probes: string[] = [];
  const claims: number[] = [];
  const result = await awaitPromotedHandoff(async () => {
    probes.push(authority.activationOwner!.startIdentity!);
    return { ...readyHealth, ok: Boolean(authority.releaseReadyAt) };
  }, () => {
    if (authority.activationOwner === ownerA) {
      authority.activationOwner = ownerB;
      delete authority.releaseReadyAt;
    }
    const expected: Record<string, number> = total ? { listener: 2 } : {};
    const hosts = candidateHandoffAdopted(expected, new Map([["listener", {
      status: "idle" as const, pendingAction: null, claimEpoch: 3, claimOwner: "replacement",
      structuredHost: { kind: "codex-app-server" as const, endpoint: "stdio:fixture", process: { pid: 11, startIdentity: "listener" },
        writerClaimEpoch: 3, eventCursor: 0, protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    }]]), owner => owner === authority.activationOwner!.startIdentity);
    claims.push(hosts.completed);
    return { hosts, markers: { completed: 0, total: 0 }, activation: activation() };
  }, () => {}, async () => { authority.releaseReadyAt = readyHealth.checkedAt; }, activation);
  expect(result.ok).toBe(true);
  expect(probes).toEqual(["first", "replacement"]);
  expect(claims).toEqual([total, total]);
});

test.each(["settled", "changed delivery", "held alias", "revoked", "other fence", "restarted controller", "replaced registry name",
  "startup", "startup with settlement sweep", "startup with changed cuts", "covered progress", "covered progress withdrawn", "unrelated progress", "ambiguous progress", "changed journal writer", "reinstalled registry trigger", "completed launch", "pending first message", "pending adoption setup",
  "late replay", "late replay cancelled", "late registry", "late registry cancelled",
  "brief reservation", "sustained reservation", "reservation then owed", "reservation then withdrawn", "held cut at fence"] as const)(
  "a historical broker at promoted verification uses the exact acknowledged cut (%s)", async scenario => {
    if (process.platform !== "linux") return;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "marker-cut-"));
    const witness = openMarkerWitness();
    const successorWitness = scenario === "restarted controller" ? openMarkerWitness() : undefined;
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const previousJournal = process.env.LLV_RUNTIME_JOURNAL;
    process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "runtime-events.sqlite");
    const journal = new RuntimeJournal(process.env.LLV_RUNTIME_JOURNAL, { structuredHosts: true });
    const state = new Database(path.join(directory, "state.sqlite"));
    const progress = new DeliveryProgressStore(path.join(directory, "delivery-progress.sqlite"), () => 1_000);
    const uuid = (n: number) => ["00000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
    const key = { engine: "claude" as const, sessionId: uuid(10) };
    const marker = sessionKeyId(key);
    const alias = "conversation_marker_alias";
    const artifact = path.join(directory, key.sessionId + ".jsonl");
    const native = { pid: 31, startIdentity: "native-fixture", bootEpoch: "boot-fixture" };
    const startup = scenario.startsWith("startup");
    const launching = ["completed launch", "pending first message", "pending adoption setup"].includes(scenario);
    const contended = scenario.includes("reservation");
    const late = scenario.startsWith("late ");
    let server: net.Server | undefined;
    let restoreProbe: (() => void) | undefined;
    const successor = captureProcessIdentity(process.pid);
    const successorClaim = "structured-host:" + JSON.stringify(successor);
    const owner = { pid: 32, startIdentity: "viewer-fixture", bootEpoch: "boot-fixture" };
    const predecessor = { container: "previous", endpoint: "http://localhost:1", image: "fixture:previous", revision: "a".repeat(40), hotStateBackend: "sqlite-v1" as const };
    const candidate = { ...predecessor, container: "next", revision: "b".repeat(40), artifactEvidence: true };
    const authority: HotStateAuthority = {
      schemaVersion: 1, mode: "sqlite", epoch: 3, updatedAt: readyHealth.checkedAt,
      releaseRevision: predecessor.revision, activationOwner: owner
    };
    const fence: HotStateAuthority = {
      ...authority, mode: "fencing", epoch: 4, checkpoint: {
        acknowledgedAt: readyHealth.checkedAt, revisions: { flows: 1, pipelines: 2, pipelinesArchive: 0, workflows: 1 },
      }
    };
    const status = (p: { pid: number }) => p.pid === native.pid ? "dead" as const : "alive" as const;
    try {
      expect(witness).toBeDefined();
      state.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture_state(value INTEGER)");
      await initializeRecipientInterruptionIndex(path.join(directory, "interruption-obligations"));
      const replayStore = new SqliteHandoffQueueStore(path.join(directory, "handoff-queue.sqlite"));
      const launch = launching ? beginLegacySpawnFixture(registry, { engine: "claude", cwd: directory, transport: "structured" }) : null;
      if (launch && launch.kind !== "created") throw new Error("fixture launch was refused");
      const launchId = launch?.receipt.launchId;
      if (launch) registry.beginStructuredHostSetup(launch.receipt.launchId, launch.receipt.admissionOwner!, 1_000);
      const turnId = launchId ? "spawn_message_" + launchId : "input-1";
      const writer = { sessionId: key.sessionId, writerId: uuid(11), process: { pid: native.pid, startIdentity: native.startIdentity } };
      const inputUuid = uuid(12), resultUuid = uuid(13);
      const sql = scenario === "settled" || scenario === "changed delivery";
      if (sql) await (await import("@/lib/runtime/claudeDeliveryStore")).importClaudeDeliveries(directory);
      const broker = new FileClaudeDeliveryLedger(path.join(directory, "claude-delivery-ledger"), false,
        sql ? process.env.LLV_RUNTIME_JOURNAL : undefined);
      await broker.recordNativeIntent(key.sessionId, { id: turnId, text: "fixture" }, "turn-started",
        { ...writer, version: 1, inputUuid, intent: "may-have-written" });
      expect(await broker.confirmNativeResult(key.sessionId, { ...writer, version: 1, inputUuids: [inputUuid], status: "completed", turnId, resultUuid })).toBe("accepted");
      fs.writeFileSync(artifact, [JSON.stringify({ type: "user", uuid: inputUuid, message: { role: "user", content: "fixture" } }),
      JSON.stringify({ type: "assistant", uuid: resultUuid, parentUuid: inputUuid, message: { role: "assistant", stop_reason: "end_turn", content: [] } })].join("\n") + "\n");
      const ledger = new FileRuntimeEventStore(path.join(directory, "structured-host-events"));
      ledger.append(key.sessionId, { kind: "turn-started", turnId, seq: 1 });
      ledger.append(key.sessionId, { kind: "turn-ended", turnId, claudeResultUuid: resultUuid, status: "completed", seq: 2 });
      ledger.append(key.sessionId, { kind: "session-status", status: "unhosted", seq: 3 });
      await ledger.pendingSync(key.sessionId);
      const exitKey = createHash("sha256").update(JSON.stringify([native.pid, native.startIdentity, native.bootEpoch])).digest("hex");
      fs.mkdirSync(path.join(directory, "host-exits"));
      fs.writeFileSync(path.join(directory, "host-exits", exitKey + ".exit.json"), JSON.stringify({ at: readyHealth.checkedAt, code: 0, signal: null }));
      if (launchId) {
        const staged = registry.stageStructuredSpawn(launchId, {
          key, artifactPath: artifact, cwd: directory, accountId: null, host: null, status: "idle",
          claimEpoch: 3, claimOwner: successorClaim, pendingAction: "spawn", structuredHost: {
            kind: "claude-broker", endpoint: "stdio:fixture", process: native, writerClaimEpoch: 3, eventCursor: 3,
            protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: [],
          },
        });
        expect(staged.kind).toBe("settled");
      }
      const conversation = launch ? registry.conversation(launch.receipt.conversationId)! : registry.ensureConversation(key.engine, artifact, "default");
      const delivered = registry.holdDelivery(conversation.id, "fixture", launchId ? "spawn_" + launchId : "native-input", "text", [], null,
        { operationId: turnId, kind: "send", policy: "queue" });
      expect(registry.beginDeliveryAttempt(delivered.id, key.sessionId)).not.toBeNull();
      if (scenario !== "pending first message") registry.recordDeliveryOutcome(delivered.id, "delivered");
      if (launchId && scenario !== "pending first message") {
        const finalized = registry.finalizeStructuredSpawn(launchId);
        expect(finalized.receipt).toMatchObject({ state: "completed", key, hostSetup: { phase: "preparing" } });
        if (scenario === "pending adoption setup") registry.beginStructuredHostAdoption(launchId, key, successor, 3);
      }
      progress.note(turnId, conversation.id, { waitReason: "queued" });
      progress.settle(turnId, "delivered", null);
      expect(progress.flush()).toBe(true);
      const entry = registry.upsert({
        key, artifactPath: artifact, cwd: directory, accountId: null, host: null, status: "dead",
        structuredHostOperationId: launchId, claimEpoch: 3, claimOwner: null, pendingAction: "handoff", hostExitProcess: native, structuredHost: {
          kind: "claude-broker", endpoint: "stdio:released", process: null, exitProcess: native, releaseHandoffClaimEpoch: 3,
          writerClaimEpoch: 3, activeTurnRef: null, eventCursor: 3, protocolVersion: null, pendingAttention: [], activeFlags: [],
        }
      });
      const stat = fs.statSync(artifact, { bigint: true });
      const sig = fileSignature(stat), subject = subjectId(entry), revision = entryRevision(entry);
      const ev = { source: "native-transcript" as const, ref: "terminal", observedAt: 1, subjectRevision: revision };
      const transcript = fact({ artifact: transcriptArtifactId(artifact), signature: sig, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs), coveredFrom: 0, bytesRead: Number(stat.size) }, ev);
      const facts: AgentFacts = {
        engine: "claude", subject, revision,
        process: fact({ status: "dead", identity: native }, ev), owner: fact("absent", ev), attention: fact([], ev),
        obligations: fact(["pending-handoff"], { ...ev, source: "operation-ledger", ref: "background-ledger:" + sig }),
        activity: fact({ tools: 0, flags: [], providerRetry: false }, ev),
        transcript,
        turn: fact({ state: "closed", nativeId: inputUuid, localRef: null, opening: "user", closing: "assistant", at: 1, tools: 0, outcome: "completed" }, ev),
      };
      registry.agentStateWrite(file => {
        file.conversations[conversation.id]!.turn = { state: "terminal", source: "assistant", terminalAt: readyHealth.checkedAt, observedAt: readyHealth.checkedAt };
        file.agentStates[subject] = {
          version: 1, subject, entryKey: marker, conversationId: conversation.id, facts, revision: 1, verdict: evaluateAgentState(facts, 1),
          observedEventCursor: 3, pendingPublication: false, divergence: null, rssBytes: null
        };
      });
      // Reserve against the provisional ID while it is still canonical.
      // The subsequent alias must not hide that physical reservation.
      if (scenario === "held alias") {
        registry.agentStateWrite(file => {
          file.conversations[alias] = { ...file.conversations[conversation.id]!, id: alias };
        });
        registry.setConversationMigration(alias, {
          intentId: "alias-hold", phase: "requested", targetId: "next", revision: 1,
          error: null, sourceGenerationId: key.sessionId, updatedAt: readyHealth.checkedAt,
        });
        const held = registry.holdDelivery(alias, "held message", "held-alias");
        expect(held.conversationId).toBe(alias);
        expect(held.state).toBe("held");
      }
      registry.agentStateWrite(file => {
        delete file.conversations[alias];
        file.conversationAliases[alias] = conversation.id;
      });
      const scope = { type: "session" as const, id: conversation.id };
      journal.append({
        scope, kind: "session-status", producer: { kind: "viewer", eventKey: "agent-state:fixture:1" }, payload: {
          conversationId: conversation.id, sessionKey: key, hostKind: "claude-broker", host: "hosted", turn: "idle", writerClaim: "fixture:3", activeTurnId: null, nativeCursor: 3, artifactPath: artifact,
        }
      });
      journal.executeOperation({ kind: "send", operationId: turnId, idempotencyKey: "native-input", conversationId: conversation.id, text: "fixture", policy: "queue" });
      journal.transitionOperation(turnId, "delivering");
      journal.transitionOperation(turnId, "delivered", { turnId });
      const { producerKind, entryUpdatedAt: _updatedAt, ...released } = registrySessionProjection(registry, conversation.id)!;
      journal.append({ scope, kind: "session-status", producer: { kind: producerKind, eventKey: "released-fixture" }, payload: released });
      const liveKey = { engine: "codex" as const, sessionId: uuid(20) };
      const livePath = path.join(directory, liveKey.sessionId + ".jsonl");
      const endpoint = "codex-unix:" + path.join(directory, "rpc.sock");
      const liveConversation = startup ? addStructuredRestartConversation(registry, directory, {
        sessionId: liveKey.sessionId, status: "idle", turn: "terminal",
      }).conversation : null;
      if (startup) {
        server = net.createServer(connection => connection.end());
        const dir = fs.openSync(directory, "r");
        try {
          await new Promise<void>((resolve, reject) => {
            server!.once("error", reject);
            server!.listen("/proc/self/fd/" + dir + "/rpc.sock", resolve);
          });
        } finally { fs.closeSync(dir); }
        fs.chmodSync(path.join(directory, "rpc.sock"), 0o600);
      }
      const live = registry.upsert({
        key: liveKey, artifactPath: livePath, cwd: directory, accountId: null, host: null, status: "idle",
        claimOwner: null, claimEpoch: 1, pendingAction: null, structuredHost: {
          kind: "codex-app-server", endpoint: startup ? endpoint : "stdio:fixture",
          process: successor, writerClaimEpoch: 1, eventCursor: 0, protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: []
        }
      });
      const read = () => readCandidateHandoffRows(directory, true, { purpose: "census" });
      const before = observeHistoricalDeaths(read(), authority, status, predecessor, candidate);
      expect(observeHistoricalDeaths(read(), fence, status, predecessor, candidate)).toBeUndefined();
      expect(observeHistoricalDeaths(read(), authority, () => "alive", predecessor, candidate)).toBeUndefined();
      const currentCensus = candidateHandoffAtFence({ hosts: {}, pendingMarkers: {} }, read(), status);
      expect(currentCensus.pendingMarkers).toEqual({});
      // An earlier controller could already have recorded this marker and
      // bound it to a witness before the deployment switched releases.
      const census = { ...currentCensus, pendingMarkers: { [marker]: 3 } };
      const inventory = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
        readOnly: true, normalize: normalizeRegistry, initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
      });
      try { expect(inventory.retirementEvidence("structured-host:" + JSON.stringify(owner))).toEqual({ hosts: [], deliveries: [], launches: [] }); }
      finally { inventory.close(); }
      const censusDir = path.join(directory, "deployments", "artifact-evidence");
      fs.mkdirSync(censusDir, { recursive: true });
      const saved = path.join(censusDir, artifactKey(candidate.container) + ".handoff.json");
      const deployment = journal.admitViewerDeployment({ idempotencyKey: "fixture-deploy", requestedRevision: candidate.revision,
        revision: candidate.revision }, owner);
      if (deployment.state !== "accepted") throw new Error("fixture deployment refused");
      const adapter = new FakeDeploymentAdapter();
      journal.updateViewerDeployment(deployment.deploymentId, { phase: "post-promotion-health", candidate, previous: predecessor,
        mcpRuntime: { candidate: null, previous: adapter.currentMcp, health: [], publications: [] } });
      const cuts = path.join(directory, "interruption-obligations");
      const cutStore = recipientInterruptionObligationStore(cuts, [alias]);
      const cutInput: InterruptionObligationInput = {
        conversationId: alias, engine: "claude", hostKey: marker, path: artifact, owner: null, claimEpoch: 3,
        turnRef: turnId, boundary: "changed", reason: "viewer-release", seat: null, recordedAt: readyHealth.checkedAt,
        checkpoint: { lastEventKind: null, lastEventAt: null },
      };
      if (scenario === "held cut at fence") expect(cutStore.record(cutInput).obligation.state).toBe("owed");
      const proof = readMarkerFenceObservations(directory, candidate, predecessor, fence, census, before, status, witness);
      expect(Boolean(proof)).toBe(!["held alias", "held cut at fence", "pending first message", "pending adoption setup"].includes(scenario));
      if (scenario === "changed delivery") await broker.recordNativeIntent(key.sessionId, { id: "late", text: "pending" }, "turn-started",
        { ...writer, version: 1, inputUuid: uuid(14), intent: "may-have-written" });
      writeJsonDurably(saved, { revision: candidate.revision, census, predecessor, fenced: true, fenceEpoch: fence.epoch, markerSources: proof });
      let active: HotStateAuthority = { ...authority, epoch: fence.epoch + 1, activationOwner: successor,
        releaseRevision: candidate.revision, activationReadyAt: readyHealth.checkedAt, releaseReadyAt: readyHealth.checkedAt };
      if (startup && liveConversation) {
        const host = Object.assign(new FakeEngineHost(undefined, {
          status: "idle", sessionKey: liveKey.sessionId, endpoint, pid: successor.pid, processStartIdentity: successor.startIdentity,
          eventCursor: 0, protocolVersion: "fixture", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
        }), { setWriterFence: () => {}, onStateChange: () => () => {} });
        let sweep: (() => void) | undefined;
        const checkpoint = Promise.withResolvers<void>();
        if (scenario === "startup with settlement sweep") {
          const interval = globalThis.setInterval;
          const timer = spyOn(globalThis, "setInterval").mockImplementation(((tick: () => void, ms: number) => {
            if (ms === 15_000) sweep = tick;
            return interval(tick, ms === 15_000 ? 2 ** 30 : ms);
          }) as typeof setInterval);
          const store = spyOn(progressModule, "deliveryProgressStore").mockReturnValue(progress);
          const write = progress.checkpoint.bind(progress);
          const observe = spyOn(progress, "checkpoint").mockImplementation(through => {
            write(through);
            if (progress.flush()) checkpoint.resolve();
            else checkpoint.reject(new Error("sweep checkpoint did not flush"));
          });
          restoreProbe = () => { observe.mockRestore(); store.mockRestore(); timer.mockRestore(); };
        }
        const adopt = async () => {
          const adopted = await adoptStructuredHostsAtStartup({
            registry, client: runtimeJournalClient(journal), schedule: () => ({ unref() {} }),
            orchestratorSeats: () => [activeSeat("fixture", 1, liveConversation.id, livePath)],
            pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
            resolveCodexOwner: () => null, adoptClaude: async () => [],
            adoptCodexHost: async id => {
              expect(id).toBe(liveKey.sessionId);
              if (scenario === "startup with settlement sweep") {
                expect(sweep).toBeDefined();
                using db = new Database(path.join(directory, "delivery-progress.sqlite"), { readonly: true });
                const rows = () => db.query("SELECT * FROM delivery_progress ORDER BY operation_id").all();
                const before = rows();
                sweep!();
                await checkpoint.promise;
                expect(db.query("SELECT value FROM delivery_progress_meta WHERE key='checked_through'").get()).toBeTruthy();
                expect(rows()).toEqual(before);
              }
              return host as never;
            },
          });
          expect(adopted.map(item => item.key)).toEqual([liveKey]);
        };
        const receipt = state.query("SELECT 1 FROM state_rows WHERE collection='tasks' AND row_key='m:waiting-form-refs-v1'");
        expect(receipt.get()).toBeNull();
        const preparing: HotStateAuthority = { ...authority, epoch: active.epoch, releaseRevision: candidate.revision };
        let adoption: Promise<void> | undefined;
        await completeViewerRuntimeActivation({
          migrateWaitingFormRefs: () => migrateWaitingFormRefsInWorker(directory, new AbortController().signal),
          initializeOperatorCapability: async () => {},
          publishHotStateActivation: () => {
            expect(receipt.get()).toBeTruthy();
            writeJsonDurably(path.join(directory, "hot-state-authority.json"), preparing);
            active = markHotStateActivationReady(directory, preparing);
          },
          startStructuredHosts: () => { adoption = adopt(); },
          startControllers: async () => {
            await adoption;
            if (scenario === "startup with changed cuts") expect(cutStore.record(cutInput).obligation.state).toBe("owed");
          },
          publishViewerReleaseReady: () => { active = markViewerReleaseReady(directory, active); },
        });
        expect(active.releaseReadyAt).toBeTruthy();
      } else registry.upsert({ ...live, claimOwner: successorClaim, claimEpoch: 2, structuredHost: { ...live.structuredHost!, writerClaimEpoch: 2 } });
      if (scenario === "unrelated progress" || scenario === "ambiguous progress") {
        progress.note("other-operation", "other-recipient", { waitReason: "queued" });
        expect(progress.flush()).toBe(true);
        if (scenario === "ambiguous progress") {
          using db = new Database(path.join(directory, "delivery-progress.sqlite"));
          db.query("UPDATE delivery_progress SET record_json=json_set(record_json,'$.conversationId',?) WHERE operation_id=?")
            .run(alias, "other-operation");
        }
      }
      if (scenario.startsWith("covered progress")) {
        progress.note("new-send", alias, { waitReason: "queued" });
        expect(progress.flush()).toBe(true);
        if (scenario === "covered progress withdrawn") {
          using db = new Database(path.join(directory, "delivery-progress.sqlite"));
          expect(db.query("DELETE FROM delivery_progress WHERE operation_id=?").run("new-send").changes).toBe(1);
        }
      }
      if (scenario === "changed journal writer") journal.append({
        scope, kind: "session-status", producer: { kind: "viewer", eventKey: "changed-writer" },
        payload: { ...released, host: "hosted", turn: "running", writerClaim: "changed:4", activeTurnId: "next-turn" },
      });
      const enqueue = () => {
        new HandoffQueue(replayStore).enqueue([{
          operationId: "late-queue", conversationId: alias, engine: key.engine,
          engineSessionId: key.sessionId, kind: "root", parentConversationId: null, hostGeneration: "previous", accountId: null,
          turnState: "idle", pendingDeliveries: [{ deliveryId: "late", clientMessageId: "late", seq: 1 }]
        }]);
      };
      if (scenario === "revoked") { enqueue(); replayStore.save([]); }
      let injected = false;
      if (late) {
        const inject = () => {
          if (injected) return;
          injected = true;
          if (scenario.startsWith("late replay")) {
            enqueue();
            if (scenario.endsWith("cancelled")) replayStore.save([]);
          } else {
            const added = registry.holdDelivery(alias, "held message", "late-held");
            expect(added.state).toBe("assigned");
            if (scenario.endsWith("cancelled")) {
              registry.discardDelivery(added.id);
              expect(registry.openDeliveries(conversation.id)).toHaveLength(0);
            }
          }
        };
        if (scenario.startsWith("late replay")) {
          const original = replayWitness.replayQueueStillAcknowledged;
          const spy = spyOn(replayWitness, "replayQueueStillAcknowledged").mockImplementation((...args) => {
            const current = original(...args); if (current) inject(); return current;
          });
          restoreProbe = () => spy.mockRestore();
        } else {
          const original = registryWitness.markerRegistryCurrent;
          const spy = spyOn(registryWitness, "markerRegistryCurrent").mockImplementation((...args) => {
            const current = original(...args); if (current) inject(); return current;
          });
          restoreProbe = () => spy.mockRestore();
        }
      }
      if (scenario === "reinstalled registry trigger") {
        const db = new Database(path.join(directory, "agent-registry.sqlite"));
        try {
          const sql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='registry_rows_changes_update'").get()!.sql;
          db.exec("DROP TRIGGER registry_rows_changes_update");
          db.exec(sql);
        } finally { db.close(); }
      }
      if (scenario === "replaced registry name") {
        const file = path.join(directory, "agent-registry.sqlite");
        fs.linkSync(file, file + ".pin");
        fs.unlinkSync(file);
        fs.linkSync(file + ".pin", file);
        fs.unlinkSync(file + ".pin");
      }
      const run = awaitPromotedHandoff(async () => readyHealth, () => {
        const rows = readCandidateHandoffRows(directory, true, { purpose: "adoption" });
        const record = JSON.parse(fs.readFileSync(saved, "utf8"));
        const settled = settledMarkerKeys(directory, candidate, record.predecessor, scenario === "other fence" ? 6 : record.fenceEpoch,
          record.census, record.markerSources, rows, status, scenario === "restarted controller" ? successorWitness : witness);
        const hosts = candidateHandoffAdopted(census.hosts, rows, owner => owner === successorClaim);
        expect(hosts).toEqual({ total: 1, completed: 1 });
        return { hosts, markers: { total: 1, completed: settled.length } };
      }, () => { }, async () => { throw new Error("still pending"); });
      if (contended || late || ["settled", "startup", "startup with settlement sweep", "completed launch", "unrelated progress"].includes(scenario)) {
        const health = await run;
        expect(health.ok).toBe(true);
        expect(injected).toBe(late);
        writeJsonDurably(path.join(directory, "hot-state-authority.json"), active);
        writeJsonDurably(path.join(directory, "viewer-release.json"), candidate);
        const digest = createHash("sha256").update(fs.readFileSync(saved)).digest("hex");
        const markerAcceptance = { censusDigest: digest, activation: readyActivation(active, candidate.revision, status)! };
        const verifier = new HostCommandViewerDeploymentAdapter(async (_action, _input, _signal, onDeadline) => {
          if (scenario === "sustained reservation") onDeadline?.(performance.now() + 200);
          return { ...health, markerAcceptance };
        }, undefined, undefined,
          () => ({ directory, witness, release() {} }));
        adapter.verifyPromoted = verifier.verifyPromoted.bind(verifier);
        const reserved: string[] = [];
        let deferred = 0;
        let betweenAttempts: Promise<void> | undefined;
        if (contended) {
          state.exec("BEGIN IMMEDIATE");
          const update = journal.updateViewerDeployment.bind(journal);
          spyOn(journal, "updateViewerDeployment").mockImplementation((id, changes, guard) => {
            try { return update(id, changes, guard); }
            catch (error) {
              if (guard && stateLockDeferral(error) && ++deferred === 1) {
                betweenAttempts = new Promise<void>((resolve, reject) => setImmediate(() => {
                  try {
                    // The event loop runs and all earlier admissions are free
                    // before the state writer commits or releases its reservation.
                    for (const file of ["runtime-events.sqlite", "agent-registry.sqlite", "handoff-queue.sqlite"]) {
                      using competitor = new Database(path.join(directory, file));
                      competitor.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK");
                    }
                    expect(cutStore.list()).toEqual([]);
                    if (scenario !== "sustained reservation") state.exec("ROLLBACK");
                    if (scenario.startsWith("reservation then")) {
                      const added = cutStore.record(cutInput);
                      expect(added.obligation.state).toBe("owed");
                      if (scenario === "reservation then withdrawn") {
                        expect(cutStore.withdraw(added.obligation.id)).toBe(true);
                        expect(cutStore.list()).toEqual([]);
                      }
                    }
                    resolve();
                  } catch (err) { reject(err); }
                }));
              }
              throw error;
            }
          });
        }
        if (scenario === "settled") {
          const update = journal.updateViewerDeployment.bind(journal);
          spyOn(journal, "updateViewerDeployment").mockImplementation((id, changes, guard) => {
            if (!guard || changes.phase !== "host-handoff") return update(id, changes, guard);
            return update(id, changes, (commit, writer) => guard(() => {
              for (const file of ["agent-registry.sqlite", "handoff-queue.sqlite", "delivery-progress.sqlite", "state.sqlite"]) {
                const competitor = new Database(path.join(directory, file), { readwrite: true, create: false });
                try {
                  competitor.exec("PRAGMA busy_timeout=0");
                  expect(() => competitor.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
                  reserved.push(file);
                } finally { competitor.close(); }
              }
              expect(() => cutStore.record(cutInput)).toThrow(RecipientInterruptionEvidenceError);
              commit();
            }, writer));
          });
        }
        const coordinator = new ViewerDeploymentCoordinator(journal, adapter, owner);
        await coordinator.recover();
        const outcome = await coordinator.waitForDeployment(deployment.deploymentId);
        await betweenAttempts;
        if (scenario === "sustained reservation") state.exec("ROLLBACK");
        if (contended) expect(deferred).toBeGreaterThan(0);
        const rolledBack = late || contended && scenario !== "brief reservation";
        expect(outcome?.phase).toBe(rolledBack ? "rolled-back" : "succeeded");
        if (scenario === "settled") {
          expect(reserved).toEqual(["agent-registry.sqlite", "handoff-queue.sqlite", "delivery-progress.sqlite", "state.sqlite"]);
          expect(cutStore.record(cutInput).created).toBe(true);
          for (const file of reserved) {
            const competitor = new Database(path.join(directory, file), { readwrite: true, create: false });
            try { competitor.exec("BEGIN IMMEDIATE; ROLLBACK"); } finally { competitor.close(); }
          }
        }
        if (rolledBack) {
          if (scenario === "sustained reservation") expect(outcome?.error).toMatch(/timed out|deadline expired/);
          else expect(outcome?.error).toContain("historical handoff evidence changed");
          expect(adapter.calls.some(call => call.startsWith("verify-host-successor:"))).toBe(false);
        }
      } else await expect(run).rejects.toThrow("still pending");
    } finally {
      restoreProbe?.();
      if (startup) await bindStructuredDeliveryQueue([], { registry, client: null });
      if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
      if (previousJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
      else process.env.LLV_RUNTIME_JOURNAL = previousJournal;
      closeMarkerWitness(successorWitness);
      closeMarkerWitness(witness);
      registry.close(); journal.close(); progress.close(); state.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each([false, true])("a busy deployment journal resumes the same expired rollback (restart %s)", async restart => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-rollback-"));
  const filename = path.join(directory, "runtime-events.sqlite");
  const journal = new RuntimeJournal(filename);
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  const candidate = { ...previous, revision: "b".repeat(40), container: "next" };
  const owner = { pid: 32, startIdentity: "original" };
  const nextOwner = { pid: 33, startIdentity: "replacement" };
  const key = "handoff-journal-wait";
  const request = { idempotencyKey: key, revision: candidate.revision };
  const receipt = journal.admitViewerDeployment({ idempotencyKey: key, requestedRevision: candidate.revision, revision: candidate.revision }, owner);
  if (receipt.state !== "accepted") throw new Error("deployment refused");
  const id = receipt.deploymentId;
  const writer = new Database(filename);
  let reopened: RuntimeJournal | undefined;
  let originalClosed = false;
  try {
    journal.updateViewerDeployment(id, { phase: "post-promotion-health", candidate, previous,
      mcpRuntime: { previous: adapter.currentMcp, candidate: null, publications: [], health: [] } });
    adapter.current = candidate;
    let verifications = 0, refusals = 0, rollbackWaits = 0;
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const update = journal.updateViewerDeployment.bind(journal);
    const observeWait = spyOn(journal, "updateViewerDeployment").mockImplementation((...args) => {
      try { return update(...args); }
      catch (error) {
        if (stateLockDeferral(error)) {
          if (args[1].phase === "host-handoff") refusals++;
          if (args[1].phase === "rolling-back" && ++rollbackWaits === 2) held.resolve();
        }
        throw error;
      }
    });
    const coordinator = new ViewerDeploymentCoordinator(journal, Object.assign(adapter, {
      async verifyPromoted() {
        verifications++;
        writer.exec("BEGIN IMMEDIATE");
        return { ...readyHealth, handoffCommit: {
          get deadline() { return refusals ? 0 : performance.now() + 60_000; },
          guard() { throw new Error("journal writer escaped"); }, release() {},
        } };
      },
    }), owner);
    await coordinator.recover();
    await held.promise;
    expect(refusals).toBe(1);
    expect(journal.activeViewerDeployment()?.phase).toBe("post-promotion-health");
    expect(adapter.calls.some(call => call.startsWith("rollback:"))).toBe(false);
    const original = journal.viewerDeployment(id)!;
    if (restart) {
      const standby = new ViewerDeploymentCoordinator(journal, adapter, nextOwner, { ownerAlive: () => true });
      expect((await standby.recover())?.owner).toEqual(owner);
      observeWait.mockRestore();
      journal.close();
      originalClosed = true;
      // The first coordinator loses its connection while its retry is asleep.
      // Its only durable decision is next to the still-locked journal.
      await expect(coordinator.waitForDeployment(id)).rejects.toThrow();
      writer.exec("ROLLBACK");
      reopened = new RuntimeJournal(filename);
    } else {
      observeWait.mockRestore();
      writer.exec("ROLLBACK");
    }
    const store = reopened ?? journal;
    const finish = store.updateViewerDeployment.bind(store);
    spyOn(store, "updateViewerDeployment").mockImplementation((...args) => {
      const next = finish(...args);
      if (args[1].phase === "rolled-back") {
        release.resolve();
        throw new Error("terminal receipt lost");
      }
      return next;
    });
    const resumed = restart ? new ViewerDeploymentCoordinator(store, adapter, nextOwner, { ownerAlive: () => false }) : coordinator;
    if (restart) await resumed.recover();
    const end = await resumed.waitForDeployment(id);
    await release.promise;
    expect(end).toMatchObject({ phase: "rolled-back", terminal: true, revision: original.revision, deploymentId: id });
    expect(end?.error).toMatch(/deadline|timed out/);
    expect(verifications).toBe(1);
    expect(adapter.calls.filter(call => call.startsWith("rollback:"))).toEqual(["rollback:next"]);
    expect(adapter.calls.some(call => /^(promote|stage-host-successor|verify-host-successor):/.test(call))).toBe(false);
    expect(await resumed.requestViewerDeployment(request)).toMatchObject({ state: "accepted", deploymentId: id, replayed: true });
    expect(store.activeViewerDeployment()).toBeNull();
  } finally {
    writer.close();
    reopened?.close();
    if (!originalClosed) journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
