import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runtimeScope } from "@/lib/runtime/contracts";
import { RuntimeJournal, RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS } from "./journal";
import { SESSION_HOST_EXPIRY, SESSION_HOST_EXPIRY_BY_EDGE } from "./journalSessionMetadata";

const NOW = 2_000_000_000;
const READ_INDEXES = ["outbox_state_sequence", "operations_event_sequence", "operations_projection_pending",
  "operations_stop_requests", "entities_kind_stamp", "entities_edge_child"];

function sandbox(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `llv-journal-read-${name}-`));
}

function dbOf(journal: RuntimeJournal): Database {
  return (journal as unknown as { db: Database }).db;
}

function plan(db: Database, sql: string): string[] {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail);
}

function hostedSession(journal: RuntimeJournal, conversationId: string): void {
  journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: `thread-${conversationId}` }, hostKind: "codex-app-server",
    host: "hosted", turn: "idle", provenance: "structured", capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
  } });
}

test("compaction after every append retires operations and outbox rows by index, keeping an owed effect", () => {
  const dir = sandbox("compaction");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true, maxEvents: 3, now: () => NOW });
  try {
    hostedSession(journal, "conv-owed");
    const owed = journal.executeOperation({ kind: "compact", operationId: "op-owed", idempotencyKey: "op-owed",
      conversationId: "conv-owed", sessionKey: { engine: "codex", sessionId: "thread-conv-owed" } });
    expect(owed.receipt.status).toBe("pending");
    const db = dbOf(journal);
    const captured: string[] = [];
    const query = db.query.bind(db);
    const exec = db.exec.bind(db);
    db.query = ((sql: string) => { captured.push(sql); return query(sql); }) as typeof db.query;
    db.exec = ((sql: string) => { captured.push(sql); return exec(sql); }) as typeof db.exec;
    try {
      for (let i = 0; i < 6; i++) journal.append({ scope: runtimeScope("flow", `flow-${i}`), kind: "flow.ready", payload: {} });
    } finally { db.query = query; db.exec = exec; }
    // The last one is the search for stops admitted without a boundary.
    const compaction = [...new Set(captured)].filter(sql =>
      /^\s*(DELETE FROM (operations|outbox)|SELECT COUNT\(\*\) AS count FROM operations|INSERT INTO outbox[^]*FROM operations)/.test(sql));
    expect(compaction.length).toBe(4);
    for (const sql of compaction) {
      const steps = plan(db, sql);
      expect(steps.filter(step => /^SCAN (operations|outbox)$/.test(step)), sql).toEqual([]);
    }
    // The window moved past the admission (event 2), and the operation that
    // still owes its effect stays answerable.
    expect(Number(db.query<{ value: string }, []>("SELECT value FROM journal_meta WHERE key = 'anchor_seq'").get()!.value)).toBeGreaterThan(2);
    expect(journal.effectBatch().map(effect => effect.kind)).toEqual(["runtime.compact"]);
    expect(db.query("SELECT operation_id FROM operations").all()).toEqual([{ operation_id: "op-owed" }]);
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a journal written before the read indexes gains them at open and answers the same snapshot", () => {
  const dir = sandbox("upgrade");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, maxEvents: 50, now: () => NOW });
  try {
    hostedSession(journal, "conv-a");
    journal.append({ scope: runtimeScope("flow", "flow-a"), kind: "flow.ready", payload: {} });
    const before = journal.snapshotJson();
    journal.close();
    const raw = new Database(filename);
    try { for (const name of READ_INDEXES) raw.exec(`DROP INDEX ${name}`); } finally { raw.close(); }
    journal = new RuntimeJournal(filename, { structuredHosts: true, maxEvents: 50, now: () => NOW });
    const names = new Set(dbOf(journal).query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(row => row.name));
    expect(READ_INDEXES.filter(name => !names.has(name))).toEqual([]);
    expect(journal.snapshotJson()).toBe(before);
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("stale-edge expiry driven from sessions equals the edge-driven answer and seeks the child index", async () => {
  const dir = sandbox("expiry");
  const filename = path.join(dir, "journal.sqlite");
  const seed = new Database(filename);
  seed.exec(`CREATE TABLE entities (kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    state_json TEXT NOT NULL, checkpoint_seq INTEGER NOT NULL, updated_at INTEGER, PRIMARY KEY(kind, id))`);
  const insert = seed.query("INSERT INTO entities VALUES (?, ?, 1, ?, ?, ?)");
  const hosts = ["dead", "unhosted", "hosted", null];
  const ages = [null, 5, RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS - 10, RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS + 10, 3_000];
  seed.transaction(() => {
    for (let i = 0; i < 40; i++) {
      const id = `session-${String(i).padStart(3, "0")}`;
      const age = ages[i % ages.length];
      insert.run("session", id, JSON.stringify({ conversationId: id, revision: 1, host: hosts[i % hosts.length], turn: "idle" }), i,
        age === null ? null : NOW - age);
      if (i % 3 !== 2) insert.run("edge", `edge-${i}`, JSON.stringify({ childConversationId: id }), i, NOW);
      if (i % 7 === 0) insert.run("edge", `edge-${i}-again`, JSON.stringify({ childConversationId: id }), i, NOW);
    }
    insert.run("edge", "edge-absent", JSON.stringify({ childConversationId: "session-absent" }), 99, NOW);
  })();
  seed.close();
  const journal = new RuntimeJournal(filename, { now: () => NOW });
  try {
    const db = dbOf(journal);
    for (let attempt = 0; attempt < 2_000; attempt++) {
      if (db.query<{ value: string }, []>("SELECT value FROM journal_meta WHERE key = 'session_host_metadata_ready'").get()?.value === "1") break;
      await Bun.sleep(2);
    }
    expect(db.query<{ value: string }, []>("SELECT value FROM journal_meta WHERE key = 'session_host_metadata_ready'").get()?.value).toBe("1");
    const R = RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS;
    const answers: (number | null)[] = [];
    for (const now of [NOW - 10_000, NOW, NOW + 3_000, NOW + R - 20, NOW + R + 100_000]) {
      const bySession = db.query<{ expires_at: number | null }, [number, number, number]>(SESSION_HOST_EXPIRY).get(R, R, now)!.expires_at;
      const byEdge = db.query<{ expires_at: number | null }, [number, number, number]>(SESSION_HOST_EXPIRY_BY_EDGE).get(R, R, now)!.expires_at;
      expect(bySession).toBe(byEdge);
      answers.push(bySession);
    }
    // The fixture exercises both a pending expiry and none left.
    expect(answers.some(answer => answer !== null)).toBe(true);
    expect(answers.at(-1)).toBeNull();
    expect(plan(db, SESSION_HOST_EXPIRY).some(step => /entities_edge_child \(kind=\? AND <expr>=\?\)/.test(step))).toBe(true);
    expect(plan(db, "SELECT id, checkpoint_seq AS stamp FROM entities WHERE kind = ? ORDER BY id")
      .some(step => step.includes("COVERING INDEX entities_kind_stamp"))).toBe(true);
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
