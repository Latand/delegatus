import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, readCandidateHandoffRows } from "./candidateLiveHandoff";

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
    const census = candidateHandoffAtFence(initial, read(), row => row.pid === 11 ? "dead" : "alive");
    expect(census).toEqual({ first: 4, joined: 1, ended: 7 });
    const verifyRows = () => readCandidateHandoffRows(directory, sqlite, { purpose: "adoption" });
    const owns = (owner: string, process: { pid: number }) => owner === "successor" && process.pid !== 11;
    const report = () => candidateHandoffAdopted(census, verifyRows(), owns);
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
    const expected = candidateHandoffAtFence({ [key]: 3 }, readCandidateHandoffRows(directory, true, { purpose: "census", includeCold: [key] }), () => "alive");
    expect(expected[key]).toBe(7);
    const report = () => candidateHandoffAdopted({ [key]: 3 }, readCandidateHandoffRows(directory, true, { purpose: "adoption" }), () => true);
    expect(report()).toEqual({ total: 1, completed: 0 });
    db.exec("INSERT INTO registry_hot_rows SELECT * FROM cold_rows");
    expect(report()).toEqual({ total: 1, completed: 1 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
