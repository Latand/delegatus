import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { normalizeRegistry } from "./registry";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";

const fixtures: { directory: string; db: Database }[] = [];
afterEach(() => {
  for (const { directory, db } of fixtures.splice(0)) {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-projections-"));
  const file = path.join(directory, "registry.sqlite");
  const connect = () => new SqliteAgentRegistryStore(file, {
    normalize: normalizeRegistry,
    initialSnapshot: () => normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
  });
  const open = () => connect().close();
  open();
  const db = new Database(file);
  fixtures.push({ directory, db });
  return { db, open, connect };
}

// Run the same projection bodies under the previous unconditional update predicates.
function unguard(db: Database) {
  db.run("DROP TRIGGER IF EXISTS registry_rows_termination_version_update");
  const incoming = "NEW.collection='conversations'";
  const either = incoming + " OR OLD.collection='conversations'";
  for (const [name, predicate] of Object.entries({
    registry_paths_update: incoming,
    registry_generation_identities_update: either,
    registry_rows_termination_update: incoming,
    registry_caller_roots_update: either,
  })) {
    const sql = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql;
    db.run(`DROP TRIGGER ${name}`);
    db.run(`CREATE TRIGGER ${name} AFTER UPDATE ON registry_rows WHEN ${predicate} ${sql.slice(sql.indexOf("BEGIN"))}`);
  }
}

function snapshot(db: Database) {
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'registry_*' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => {
    // Random lineage IDs, invalidation tokens and owner paging cursors are local to each
    // database. Compare their payloads, including generation ordinals and duplicates.
    const columns = name === "registry_termination_versions" ? "id,engine,total,length(version)"
      : name === "registry_lifecycle_origin" ? "id,length(lineage)"
      : name === "registry_termination_owners" ? "conversation_id,entry_key" : "*";
    return [name, db.query(`SELECT ${columns} FROM ${name}`).values().map(row => JSON.stringify(row)).sort()];
  }));
}

const put = `INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES (?,?,?,?)
  ON CONFLICT(collection,row_key) DO UPDATE SET value_json=excluded.value_json,row_order=excluded.row_order`;
const at = "2026-01-01T00:00:00Z";
const conversation = {
  engine: "codex", updatedAt: at, generations: [{ id: "s0", path: "p0", launchProfile: { role: "root" } }],
};
const history = {
  ...conversation,
  generations: [...conversation.generations, { id: "s1", path: "p1" }, ...conversation.generations],
  continuityPaths: ["p0", "p2", "p2"],
};

test("all registry projections match unconditional refresh through mixed writes and cold promotions", () => {
  const actual = fixture().db;
  const reference = fixture().db;
  unguard(reference);
  const pair = [actual, reference];
  let seed = 193;
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  const collections = ["conversations", "conversations", "entries", "receipts"];
  for (const db of pair) db.run("BEGIN");
  for (let i = 0; i < 4000; i++) {
    const collection = collections[pick(collections.length)]!;
    const index = pick(24);
    const id = "s" + index;
    const key = collection === "entries" ? "codex:" + id : id;
    const order = pick(100);
    const updatedAt = new Date(Date.UTC(2026, 0, 1) + i).toISOString();
    const action = pick(10);
    const artifactPath = "p" + pick(12);
    const value = JSON.stringify(collection === "conversations" ? {
      id, updatedAt, engine: pick(2) ? "codex" : "claude",
      generations: Array.from({ length: pick(4) }, () => ({
        id: "s" + pick(24), path: "p" + pick(12), launchProfile: { role: pick(3) ? "worker" : "root" },
      })),
      continuityPaths: pick(2) ? [artifactPath, artifactPath] : undefined,
    } : collection === "entries" ? {
      key: { engine: "codex", sessionId: id }, artifactPath, updatedAt, status: pick(2) ? "dead" : "idle",
      structuredHost: { kind: "codex-app-server" }, structuredTerminationSurvivors: [{ pid: index + 10 }],
    } : { launchId: id, updatedAt, state: pick(2) ? "completed" : "pending" });
    for (const db of pair) {
      if (action === 0) db.query("DELETE FROM registry_rows WHERE collection=? AND row_key=?").run(collection, key);
      else if (action === 1) {
        const archive = db.query<{ id: number }, [string, string]>(`INSERT INTO registry_archive(collection,row_key,value_json,row_order)
          SELECT collection,row_key,value_json,row_order FROM registry_rows WHERE collection=? AND row_key=? RETURNING id`).get(collection, key);
        if (archive) db.query(`INSERT INTO registry_cold VALUES (?,?,?)
          ON CONFLICT(collection,row_key) DO UPDATE SET archive_id=excluded.archive_id`).run(collection, key, archive.id);
      } else if (action <= 4) {
        db.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.updatedAt',?) WHERE collection=? AND row_key=?")
          .run(updatedAt, collection, key);
      } else if (action === 5) {
        db.query("UPDATE registry_rows SET row_order=? WHERE collection=? AND row_key=?").run(order, collection, key);
      } else db.query(put).run(collection, key, value, order);
    }
    if (i % 500 === 499) expect(snapshot(actual)).toEqual(snapshot(reference));
  }
  for (const db of pair) db.run("COMMIT");
  expect(snapshot(actual)).toEqual(snapshot(reference));
});

test("startup upgrades connected writers once and a metadata edit only rotates termination evidence", () => {
  const { db, open } = fixture();
  db.query(put).run("conversations", "c", JSON.stringify(history), 1);
  db.query(put).run("entries", "codex:other", JSON.stringify({ artifactPath: "p0", status: "idle" }), 2);
  unguard(db);
  const update = db.query("UPDATE registry_rows SET value_json=? WHERE collection='conversations' AND row_key='c'");
  const schema = () => db.query("PRAGMA schema_version").get();
  const before = schema();
  open();
  const upgraded = schema();
  expect(upgraded).not.toEqual(before);
  db.run("BEGIN IMMEDIATE");
  try {
    open();
    expect(schema()).toEqual(upgraded);
  } finally { db.run("ROLLBACK"); }

  for (const table of ["conversation_paths", "generation_identities", "termination_generations",
    "termination_paths", "termination_owners", "caller_roots"]) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(`CREATE TEMP TRIGGER watch_${table}_${event} BEFORE ${event} ON registry_${table}
        BEGIN SELECT RAISE(ABORT,'rewrote ${table}'); END`);
    }
  }
  const version = () => db.query("SELECT version FROM registry_termination_versions WHERE id='c'").get();
  const prior = version();
  expect(prior).not.toBeNull();
  update.run(JSON.stringify({ ...history, title: "edited" }));
  expect(version()).not.toEqual(prior);
});

test("individual inputs refresh their projections and invalid paths still roll back", () => {
  const { db } = fixture();
  const write = (value: object) => db.query(put).run("conversations", "c", JSON.stringify(value), 1);
  write(conversation);
  write({ ...conversation, engine: "claude" });
  expect(db.query("SELECT entry_key FROM registry_generation_identities").get()).toEqual({ entry_key: "claude:s0" });
  expect(db.query("SELECT entry_key FROM registry_termination_generations").get()).toEqual({ entry_key: "claude:s0" });
  const changed = { ...conversation, engine: "claude", continuityPaths: ["p1"] };
  write(changed);
  for (const table of ["conversation_paths", "termination_paths"]) {
    expect(db.query(`SELECT path FROM registry_${table} ORDER BY path`).all()).toEqual([{ path: "p0" }, { path: "p1" }]);
  }
  write({ ...changed, generations: [{ id: "s1", path: "p1" }] });
  expect(db.query("SELECT * FROM registry_caller_roots").all()).toEqual([]);
  expect(db.query("SELECT entry_key FROM registry_generation_identities").get()).toEqual({ entry_key: "claude:s1" });
  write(conversation);
  const before = snapshot(db);
  expect(() => write({ ...conversation, continuityPaths: null })).toThrow();
  expect(snapshot(db)).toEqual(before);
});

test("an unchanged writer still fills absent conversation projections", () => {
  const { db } = fixture();
  db.query(put).run("conversations", "c", JSON.stringify(conversation), 1);
  for (const table of ["conversation_paths", "generation_identities", "termination_generations",
    "termination_paths", "termination_versions", "caller_roots"]) {
    const rows = () => db.query(`SELECT * FROM registry_${table}`).all();
    expect(rows()).toHaveLength(1);
    db.run(`DELETE FROM registry_${table}`);
    db.run("UPDATE registry_rows SET value_json=value_json WHERE collection='conversations'");
    expect(rows()).toHaveLength(1);
  }
});

for (const [table, condition, writeEntry] of [
  ["termination_generations", "ordinal=1"],
  ["termination_generations", "ordinal=1", true],
  ["termination_paths", "path='p1'"],
  ["termination_paths", "path='p2'"],
  ["generation_identities", "entry_key='codex:s1'"],
  ["conversation_paths", "path='p1'"],
  ["conversation_paths", "path='p2'"],
  ["generation_identities", "rowid=(SELECT min(rowid) FROM registry_generation_identities WHERE entry_key='codex:s0')"],
] as const) {
  const scenario = writeEntry ? "after an intervening entry write" : "after upgrade";
  test(`a title edit restores one missing row in ${table} (${condition}) ${scenario}`, () => {
    const actual = fixture();
    const reference = fixture();
    for (const { db, connect, open } of [reference, actual]) {
      const store = connect();
      try {
        unguard(db);
        const write = db.query(put);
        write.run("conversations", "c", JSON.stringify(history), 1);
        expect(db.query(`DELETE FROM registry_${table} WHERE conversation_id='c' AND ${condition}`).run().changes).toBe(1);
        if (db === actual.db) open();
        if (writeEntry) {
          write.run("entries", "codex:s1", JSON.stringify({
            key: { engine: "codex", sessionId: "s1" }, artifactPath: "p1", status: "idle",
          }), 2);
          expect(db.query("SELECT entry_key FROM registry_termination_owners").all()).toEqual([{ entry_key: "codex:s1" }]);
        }
        write.run("conversations", "c", JSON.stringify({ ...history, title: "edited" }), 1);

        const first = store.terminationPage("c", 0, 1);
        expect(first.totalGenerations).toBe(3);
        expect(first.nextOffset).toBe(1);
        expect(first.complete).toBe(false);
        const last = store.terminationPage("c", first.nextOffset, 2);
        expect(last.nextOffset).toBe(3);
        expect(last.complete).toBe(true);
        if (writeEntry) expect(Object.keys(last.snapshot.entries)).toEqual(["codex:s1"]);
        expect([first, last].flatMap(page => page.snapshot.conversations.c!.generations))
          .toEqual(history.generations.map(({ id, path }) => ({ id, path })));
        expect(store.terminationIdentity({ path: "p1" })?.id).toBe("c");
        expect(store.conversationKeysForHost("codex:s1", "unused")).toEqual(["c"]);
        expect(store.conversationKeysForHost("unused", "p2")).toEqual(["c"]);
      } finally { store.close(); }
    }
    expect(snapshot(actual.db)).toEqual(snapshot(reference.db));
  });
}

test("a title edit restores a missing path owner without moving an intact owner's cursor", () => {
  const actual = fixture();
  const reference = fixture();
  for (const { db, connect } of [reference, actual]) {
    const store = connect();
    try {
      if (db === reference.db) unguard(db);
      db.query(put).run("conversations", "c", JSON.stringify(history), 1);
      for (const sessionId of ["other", "kept", "s0"]) {
        db.query(put).run("entries", "codex:" + sessionId, JSON.stringify({
          key: { engine: "codex", sessionId }, artifactPath: "p0", status: "idle",
        }), 2);
      }
      const cursor = () => db.query(`SELECT ordinal FROM registry_termination_owners
        WHERE conversation_id='c' AND entry_key='codex:kept'`).get();
      const before = cursor();
      expect(before).not.toBeNull();
      for (const title of ["owner alone", "owner and dependencies"]) {
        expect(db.query(`DELETE FROM registry_termination_owners
          WHERE conversation_id='c' AND entry_key='codex:other'`).run().changes).toBe(1);
        if (title === "owner and dependencies") {
          expect(db.query("DELETE FROM registry_termination_paths WHERE path='p0'").run().changes).toBe(1);
          expect(db.query("DELETE FROM registry_termination_generations WHERE id='s0'").run().changes).toBe(2);
        }
        db.query(put).run("conversations", "c", JSON.stringify({ ...history, title }), 1);
        const page = store.terminationPage("c", 0, 10);
        expect(page.complete).toBe(true);
        expect(Object.keys(page.snapshot.entries).sort()).toEqual(["codex:kept", "codex:other", "codex:s0"]);
        expect(db.query("SELECT entry_key FROM registry_termination_owners ORDER BY entry_key").all())
          .toEqual([{ entry_key: "codex:kept" }, { entry_key: "codex:other" }]);
        if (db === actual.db) expect(cursor()).toEqual(before);
      }
    } finally { store.close(); }
  }
  expect(snapshot(actual.db)).toEqual(snapshot(reference.db));
});
