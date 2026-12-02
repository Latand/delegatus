import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { HotStateAuthority } from "@/lib/state/hotStateAuthority";
import { awaitPromotedHandoff, retiredHandoffHosts, candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, readCandidateHandoffRows } from "./candidateLiveHandoff";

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
    expect(census).toEqual({ hosts: { first: 4, joined: 1 }, pendingMarkers: { ended: 7 } });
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
    expect(census).toEqual({ hosts: { "codex:released": 7 }, pendingMarkers: { "codex:old": 2, "codex:pending": 4 } });
    for (const mismatch of [{ epoch: 4 }, { revision: "b".repeat(40) }, { activationOwner: { ...owner, bootEpoch: "older" } },
      { hosts: [{ ...host, claimOwner: "other" }] }, { hosts: [{ ...host, claimEpoch: -1 }] }]) {
      fs.writeFileSync(filename, JSON.stringify({ ...report, ...mismatch }));
      expect(() => retiredHandoffHosts(directory, fence)).toThrow();
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("an old marker alone cannot add a host or erase an unproved obligation at the fence", () => {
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
    db.exec("DELETE FROM registry_hot_rows");
    const fenced = candidateHandoffAtFence(initial, read(), () => "dead");
    expect(fenced).toEqual({ hosts: { spawn: 5 }, pendingMarkers: { "old-busy": 3, "old-quiet": 3 } });
    expect(candidateHandoffAdopted(fenced.pendingMarkers, read(), () => true)).toEqual({ total: 2, completed: 0 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

const readyHealth = {
  checkedAt: "2026-01-01T00:00:00Z", endpoint: "fixture", processReady: true, rootStatus: 200,
  authenticatedStatus: null, unauthorizedStatus: null, assets: [], ok: true,
};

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
