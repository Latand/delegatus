import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { initializeStateCollections, SqliteStateCollection } from "./sqliteStateStore";
import { DatabaseReplacedError } from "./currentDatabase";
import { READ_CACHE_MAX_BYTES, READ_CACHE_MAX_SLOTS } from "./collectionReadCache";

type Row = { id: string; nested: { text: string } };
const row = (id: string, text = id): Row => ({ id, nested: { text } });

function fixture(run: (filename: string) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-read-cache-"));
  const filename = path.join(root, "state.sqlite");
  initializeStateCollections(filename, [{ collection: "fixture", schemaVersion: 1,
    migrationId: "fixture", key: (r: Row) => r.id, loadRecords: () => [row("a"), row("b")] }]);
  return Promise.resolve().then(() => run(filename)).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

function options(decode: (value: unknown) => Row, authority = () => "one") {
  return { collection: "fixture", schemaVersion: 1, busyMessage: "busy", readCacheKey: "fixture-v1",
    key: (r: Row) => r.id, decode, clone: (r: Row) => structuredClone(r), decodeAuthority: authority, strictDecode: true };
}

test("separate readers share decoded data, retain independent mutable snapshots and observe peer writes", () => fixture(filename => {
  let decodes = 0;
  const decode = (v: unknown) => { decodes++; return v as Row; };
  const first = new SqliteStateCollection(filename, options(decode));
  const second = new SqliteStateCollection(filename, options(decode));
  first.snapshot();
  expect(decodes).toBe(2);
  const copy = second.snapshot();
  expect(decodes).toBe(2);
  copy[0]!.nested.text = "caller edit";
  expect(first.snapshot()[0]!.nested.text).toBe("a");
  second.boundedPatch(2, tx => { tx.put(row("a", "peer edit")); tx.delete("b"); });
  expect(first.snapshot()).toEqual([row("a", "peer edit")]);
  const count = decodes;
  expect(second.snapshot()).toEqual([row("a", "peer edit")]);
  expect(decodes).toBe(count);
}));

test("decoder authority and version separate caches, and replacement at the same revision invalidates them", () => fixture(filename => {
  let authority = "one";
  let decodes = 0;
  const decode = (v: unknown) => { decodes++; return v as Row; };
  const store = new SqliteStateCollection(filename, options(decode, () => authority));
  store.snapshot();
  authority = "two";
  store.snapshot();
  expect(decodes).toBe(4);
  new SqliteStateCollection(filename, { ...options(decode, () => authority), readCacheKey: "fixture-v2" }).snapshot();
  expect(decodes).toBe(6);
  const replacement = `${filename}.replacement`;
  initializeStateCollections(replacement, [{ collection: "fixture", schemaVersion: 1,
    migrationId: "fixture", key: (r: Row) => r.id, loadRecords: () => [row("fresh")] }]);
  // Close/checkpoint the replacement before publishing its inode at the name.
  const db = new Database(replacement);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  fs.renameSync(filename, `${filename}.old`);
  for (const suffix of ["-wal", "-shm"]) if (fs.existsSync(filename + suffix)) fs.renameSync(filename + suffix, filename + ".old" + suffix);
  fs.renameSync(replacement, filename);
  expect(store.snapshot()).toEqual([row("fresh")]);
}));

test("cold selection stops decoding at its limit, skips rejected records and pins pages across peer writes", () => fixture(async filename => {
  let decodes = 0;
  const decode = (v: unknown) => { decodes++; return (v as Row).id === "opaque" ? null : v as Row; };
  const opts = { ...options(v => v as Row), decode, preserveRejectedRecords: true };
  const store = new SqliteStateCollection(filename, opts);
  const peer = new SqliteStateCollection(filename, opts);
  peer.boundedPatch(3, tx => { tx.put(row("opaque")); tx.put(row("c")); tx.put(row("d")); });
  expect(await store.selectReadonlyAsync(() => true, 1)).toEqual([row("a")]);
  expect(decodes).toBe(1);
  let changed = false;
  const selected = await store.selectReadonlyAsync(record => {
    if (!changed) { changed = true; peer.boundedPatch(2, tx => { tx.delete("b"); tx.put(row("new")); }); }
    return record.id !== "a";
  }, 3);
  expect(selected.map(r => r.id)).toEqual(["b", "c", "d"]);
  expect((await store.selectReadonlyAsync(() => true, 20)).map(r => r.id)).toEqual(["a", "c", "d", "new"]);
  const db = new Database(filename);
  db.query("UPDATE state_rows SET value_json = ? WHERE collection = 'fixture' AND row_key = 'a'").run("{corrupt");
  db.close();
  await expect(store.selectReadonlyAsync(() => true, 1)).rejects.toThrow();
}));

test("scope churn evicts decoded graphs even when old collection instances survive", () => fixture(filename => {
  let decodes = 0;
  const decode = (v: unknown) => { decodes++; return v as Row; };
  const first = new SqliteStateCollection(filename, options(decode));
  first.snapshot();
  for (let n = 0; n < READ_CACHE_MAX_SLOTS + 1; n++) {
    new SqliteStateCollection(filename, { ...options(decode), readCacheKey: `version-${n}` }).snapshot();
  }
  const before = decodes;
  first.snapshot();
  expect(decodes).toBe(before + 2);
}));

test("thirty live collections keep the first one decoded (#3809)", () => fixture(filename => {
  let decodes = 0;
  const decode = (v: unknown) => { decodes++; return v as Row; };
  const first = new SqliteStateCollection(filename, options(decode));
  first.snapshot();
  for (let n = 0; n < 30; n++) {
    new SqliteStateCollection(filename, { ...options(decode), readCacheKey: `live-${n}` }).snapshot();
  }
  const before = decodes;
  first.snapshot();
  expect(decodes).toBe(before);
}));

test("oversized collections are returned but never retained by the shared cache", () => fixture(async filename => {
  let decodes = 0;
  const store = new SqliteStateCollection(filename, options(v => { decodes++; return v as Row; }));
  // The cache charges two bytes per character, so these rows together exceed the limit.
  const large = "x".repeat(READ_CACHE_MAX_BYTES / 16 + 1);
  for (let n = 0; n < 8; n++) store.boundedPatch(1, tx => tx.put(row(`large-${n}`, large)));
  expect(store.loadReadonly()).toHaveLength(10);
  const before = decodes;
  expect(store.loadReadonly()).toHaveLength(10);
  expect(decodes).toBe(before + 10);
  const asynchronous = decodes;
  expect(await store.snapshotAsync()).toHaveLength(10);
  expect(decodes).toBe(asynchronous + 10);
}));

test("a cold asynchronous read refuses an authority change during decoding", () => fixture(async filename => {
  let authority = "one";
  const decode = (value: unknown) => { authority = "two"; return value as Row; };
  const store = new SqliteStateCollection(filename, options(decode, () => authority));
  await expect(store.snapshotAsync()).rejects.toThrow("snapshot changed");
}));

test.each([false, true])("a refused database swap fill cannot poison a fresh reader (incremental: %s)", incremental => fixture(filename => {
  let swap: (() => void) | undefined;
  const decode = (value: unknown) => { const replace = swap; swap = undefined; replace?.(); return value as Row; };
  const store = new SqliteStateCollection(filename, options(decode));
  if (incremental) {
    store.snapshot();
    store.boundedPatch(1, tx => tx.put(row("a", "updated A")));
  }
  const replacement = `${filename}.replacement`;
  initializeStateCollections(replacement, [{ collection: "fixture", schemaVersion: 1,
    migrationId: "fixture", key: (r: Row) => r.id, loadRecords: () => [row("fresh B")] }]);
  const db = new Database(replacement);
  db.query("UPDATE state_collections SET revision = ? WHERE collection = 'fixture'").run(store.revision());
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  swap = () => {
    fs.renameSync(filename, `${filename}.old`);
    for (const suffix of ["-wal", "-shm"]) {
      if (fs.existsSync(filename + suffix)) fs.renameSync(filename + suffix, filename + ".old" + suffix);
    }
    fs.renameSync(replacement, filename);
  };
  expect(() => store.snapshot()).toThrow(DatabaseReplacedError);
  const fresh = new SqliteStateCollection(filename, options(decode));
  expect(fresh.snapshot()).toEqual([row("fresh B")]);
  expect(store.snapshot()).toEqual([row("fresh B")]);
}));

test.each([false, true])("a refused authority transition fill cannot poison a fresh reader (incremental: %s)", incremental => fixture(filename => {
  let authority = "one", transition = false;
  const decode = (value: unknown): Row => {
    const projection = authority;
    if (transition) { authority = "two"; transition = false; }
    return row((value as Row).id, projection);
  };
  const opts = options(decode, () => authority);
  const store = new SqliteStateCollection(filename, opts);
  if (incremental) {
    store.snapshot();
    store.boundedPatch(1, tx => tx.put(row("c")));
  }
  transition = true;
  expect(() => store.snapshot()).toThrow("snapshot changed");
  const expected = [row("a", "two"), row("b", "two"), ...(incremental ? [row("c", "two")] : [])];
  expect(new SqliteStateCollection(filename, opts).snapshot()).toEqual(expected);
  expect(store.snapshot()).toEqual(expected);
}));

test("the active, archive and task working set fits together without repeated decoding", () => fixture(filename => {
  let decodes = 0;
  const decode = (value: unknown) => { decodes++; return value as Row; };
  const collections = [
    { collection: "active-fixture", characters: 30 * 1024 * 1024 },
    { collection: "pipelines_archive", characters: 110 * 1024 * 1024 },
    { collection: "tasks-fixture", characters: 8 * 1024 * 1024 },
  ];
  initializeStateCollections(filename, collections.map(({ collection, characters }) => ({ collection,
    schemaVersion: 1, migrationId: "working-set", key: (r: Row) => r.id,
    loadRecords: () => [row("working-set", "x".repeat(characters))] })));
  const readers = collections.map(({ collection }) => new SqliteStateCollection(filename, { ...options(decode), collection }));
  for (const reader of readers) reader.loadReadonly();
  expect(decodes).toBe(3);
  for (const reader of readers) reader.loadReadonly();
  expect(decodes).toBe(3);
}));

test("ordered key selection seeks metadata only, deduplicates and observes peer deletes", () => fixture(filename => {
  let decodes = 0;
  const opts = options(value => { decodes++; return value as Row; });
  const store = new SqliteStateCollection(filename, opts);
  const peer = new SqliteStateCollection(filename, opts);
  expect(store.keysInOrder(["missing", "b", "a", "a"], 8)).toEqual(["a", "b"]);
  expect(store.keysInOrder(["b", "a"], 1)).toEqual(["a"]);
  expect(store.keysInOrder([], 8)).toEqual([]);
  expect(store.keysInOrder(["a"], 0)).toEqual([]);
  expect(store.keysInOrder(["missing"], 8)).toEqual([]);
  expect(decodes).toBe(0);
  peer.boundedPatch(1, tx => { tx.delete("a"); });
  const afterWrite = decodes;
  expect(store.keysInOrder(["a", "b"], 8)).toEqual(["b"]);
  expect(decodes).toBe(afterWrite);
}));


test("asynchronous shared reads yield while cold, clone nothing, and reuse warm rows", () => fixture(async filename => {
  let decodes = 0, clones = 0;
  const peer = new SqliteStateCollection(filename, options(value => value as Row));
  peer.replaceSync(Array.from({ length: 64 }, (_, i) => row(`row-${i}`)));
  const store = new SqliteStateCollection(filename, { ...options(value => { decodes++; return value as Row; }),
    clone: value => { clones++; return structuredClone(value); } });
  let observedYield = false;
  const observed = new Promise<void>(resolve => setImmediate(() => { observedYield = decodes < 64; resolve(); }));
  const cold = await store.loadReadonlyAsync();
  await observed;
  expect(observedYield).toBe(true);
  expect(cold).toHaveLength(64);
  expect(clones).toBe(0);
  const count = decodes;
  expect(await store.loadReadonlyAsync()).toBe(cold);
  expect(decodes).toBe(count);
  peer.boundedPatch(1, tx => tx.put(row("row-0", "updated")));
  expect((await store.loadReadonlyAsync())[0]).toEqual(row("row-0", "updated"));
  expect(decodes - count).toBe(1);
  expect(clones).toBe(0);
}));

test("a peer write during asynchronous cold preparation refuses publication and a retry recovers", () => fixture(async filename => {
  const peer = new SqliteStateCollection(filename, options(value => value as Row));
  peer.replaceSync(Array.from({ length: 32 }, (_, i) => row(`row-${i}`)));
  let changed = false;
  const store = new SqliteStateCollection(filename, { ...options(value => {
    if (!changed) { changed = true; queueMicrotask(() => peer.boundedPatch(1, tx => tx.put(row("row-0", "peer")))); }
    return value as Row;
  }), readCacheKey: "async-race" });
  await expect(store.loadReadonlyAsync()).rejects.toThrow("snapshot changed");
  expect((await store.loadReadonlyAsync())[0]).toEqual(row("row-0", "peer"));
}));

test("a patch reads only the rows it names and appends after the last stored row (#3809)", () => fixture(filename => {
  const store = new SqliteStateCollection(filename, options(v => v as Row));
  const statements: string[] = [];
  const query = Database.prototype.query;
  Database.prototype.query = function (this: Database, sql: string) {
    statements.push(sql);
    return query.call(this, sql);
  } as typeof query;
  try {
    store.patchSync(() => ({ records: [row("b", "edited"), row("c")] }));
  } finally { Database.prototype.query = query; }
  const payloadReads = statements.filter(sql => /SELECT[^;]*value_json[^;]*FROM state_rows/i.test(sql));
  expect(payloadReads.length).toBeGreaterThan(0);
  for (const sql of payloadReads) expect(sql).toMatch(/row_key\s*(=|IN)/i);
  expect(store.snapshot()).toEqual([row("a"), row("b", "edited"), row("c")]);
  store.patchSync(() => ({ records: [], deleteKeys: ["a", "missing"] }));
  expect(store.snapshot()).toEqual([row("b", "edited"), row("c")]);
}));

function execute(filename: string, sql: string) {
  const db = new Database(filename);
  try { db.exec(sql); } finally { db.close(); }
}

for (const state of ["cold", "warm", "evicted", "stale", "added", "removed", "changed", "journal gap", "rollback", "schema"] as const) {
  test(`async collection read with ${state} cache state never enters the synchronous reader`, () => fixture(async filename => {
    const decoded: string[] = [];
    const reader = new SqliteStateCollection(filename, { ...options(value => {
      const record = value as Row;
      decoded.push(record.id);
      return record;
    }), compatibleSchemaVersions: [2] });
    const writer = new SqliteStateCollection(filename, options(value => value as Row));
    const refuse = () => { throw new Error("synchronous collection load"); };
    reader.loadReadonly = refuse;
    Object.assign(reader, { loadFull: refuse });
    const before = state === "cold" ? undefined : await reader.loadReadonlyAsync();
    decoded.length = 0;
    let expected = [row("a"), row("b")];
    let reads = ["a", "b"];
    switch (state) {
      case "cold": break;
      case "warm": reads = []; break;
      case "evicted":
        for (let i = 0; i < READ_CACHE_MAX_SLOTS; i++) {
          const opts = { ...options(value => value as Row), readCacheKey: `evict-${i}` };
          await new SqliteStateCollection(filename, opts).loadReadonlyAsync();
        }
        break;
      case "added":
        writer.boundedPatch(1, tx => tx.put(row("c")));
        expected.push(row("c"));
        reads = ["c"];
        break;
      case "removed":
        writer.boundedPatch(1, tx => tx.delete("b"));
        expected.pop();
        reads = [];
        break;
      case "schema":
        execute(filename, "UPDATE state_collections SET schema_version=2 WHERE collection='fixture'");
        break;
      default:
        writer.boundedPatch(1, tx => tx.put(row("b", "new")));
        expected = [row("a"), row("b", "new")];
        if (state === "changed") reads = ["b"];
        if (state === "stale") execute(filename, "UPDATE state_collections SET change_floor=revision WHERE collection='fixture'");
        if (state === "rollback") execute(filename, "UPDATE state_collections SET revision=0 WHERE collection='fixture'");
        if (state === "journal gap") execute(filename, "DELETE FROM state_changes WHERE collection='fixture'");
    }
    const after = await reader.loadReadonlyAsync();
    expect(after).toEqual(expected);
    expect(decoded.sort()).toEqual(reads);
    if (state === "warm") expect(after).toBe(before!);
    expect(await reader.loadReadonlyAsync()).toBe(after);
  }));
}

test.each(["alone", "with sync peer"])("a missing intermediate change revision rebuilds even with later changes (%s)", mode => fixture(async filename => {
  const store = new SqliteStateCollection(filename, options(value => value as Row));
  await store.loadReadonlyAsync();
  store.boundedPatch(1, tx => tx.put(row("a", "first")));
  execute(filename, "DELETE FROM state_changes WHERE collection='fixture'");
  store.boundedPatch(1, tx => tx.delete("b"));
  if (mode === "with sync peer") {
    const peer = new SqliteStateCollection(filename, options(value => value as Row));
    expect(peer.loadReadonly()).toEqual([row("a", "first")]);
  }
  Object.assign(store, { loadFull: () => { throw Error("synchronous fallback"); } });
  expect(await store.loadReadonlyAsync()).toEqual([row("a", "first")]);
}));

test("a warm asynchronous read refuses an incompatible schema", () => fixture(async filename => {
  const store = new SqliteStateCollection(filename, options(value => value as Row));
  await store.loadReadonlyAsync();
  execute(filename, "UPDATE state_collections SET schema_version=3 WHERE collection='fixture'");
  await expect(store.loadReadonlyAsync()).rejects.toThrow("unsupported fixture SQLite schema");
}));

test("a large warm delta yields between payloads and reads each final key once", () => fixture(async filename => {
  let decoded = 0, atYield = 0;
  let beat: ReturnType<typeof setImmediate> | undefined;
  const store = new SqliteStateCollection(filename, options(value => {
    if (++decoded === 1) beat = setImmediate(() => { atYield = decoded; });
    return value as Row;
  }));
  const writer = new SqliteStateCollection(filename, options(value => value as Row));
  const held = await store.loadReadonlyAsync();
  const added = Array.from({ length: 270 }, (_, i) => row(`entry-${i}`));
  writer.patchSync(() => ({ records: added }));
  writer.boundedPatch(1, tx => tx.put(row("entry-0", "latest")));
  if (beat) clearImmediate(beat);
  decoded = 0;
  const result = await store.loadReadonlyAsync().finally(() => { if (beat) clearImmediate(beat); });
  expect(atYield).toBeGreaterThan(0);
  expect(atYield).toBeLessThan(added.length);
  expect(decoded).toBe(added.length);
  expect(result[0]).toBe(held[0]);
  expect(result[2]).toEqual(row("entry-0", "latest"));
  expect(result).toHaveLength(272);
}));

test.each(["write", "authority", "schema"])("a %s racing a warm delta cannot publish a mixed snapshot", cause => fixture(async filename => {
  let authority = "first", race = false;
  const peer = new SqliteStateCollection(filename, options(value => value as Row));
  const reader = new SqliteStateCollection(filename, { ...options(value => {
    if (race) {
      race = false;
      queueMicrotask(() => {
        if (cause === "write") peer.boundedPatch(1, tx => tx.delete("a"));
        if (cause === "authority") authority = "second";
        if (cause === "schema") execute(filename, "UPDATE state_collections SET schema_version=2 WHERE collection='fixture'");
      });
    }
    return value as Row;
  }, () => authority), compatibleSchemaVersions: [2] });
  const before = await reader.loadReadonlyAsync();
  peer.boundedPatch(1, tx => tx.put(row("b", "new")));
  race = true;
  await expect(reader.loadReadonlyAsync()).rejects.toThrow("snapshot changed");
  expect(before).toEqual([row("a"), row("b")]);
  expect(await reader.loadReadonlyAsync()).toEqual([...(cause === "write" ? [] : [row("a")]), row("b", "new")]);
}));

test("a separate process edits and deletes archived rows without a collection journal", () => fixture(async filename => {
  const collection = "pipelines_archive";
  initializeStateCollections(filename, [{ collection, schemaVersion: 1, migrationId: "archive-fixture",
    key: (r: Row) => r.id, loadRecords: () => [row("a", "original"), row("b"), row("c")] }]);
  const decoded: string[] = [];
  const reader = new SqliteStateCollection(filename, { ...options(value => {
    decoded.push((value as Row).id);
    return value as Row;
  }), collection, deferTextLongerThan: 4 });
  const before = await reader.loadReadonlyAsync();
  expect(before[0]!.nested.text).toBe("original");
  decoded.length = 0;
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='a'")
      .run(JSON.stringify({ id: "a", nested: { text: "replacement" } }));
    db.exec("DELETE FROM state_rows WHERE collection='pipelines_archive' AND row_key='b'; COMMIT");
    db.close();
  `, filename], { stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code, error).toBe(0);
  const after = await reader.loadReadonlyAsync();
  expect(decoded).toEqual(["a"]);
  expect(after.map(r => r.id)).toEqual(["a", "c"]);
  expect(after[1]).toBe(before[2]);
  expect(after[0]!.nested.text).toBe("replacement");
}));

test("an archive edit during a delta refuses publication even with the same collection revision", () => fixture(async filename => {
  const collection = "pipelines_archive";
  initializeStateCollections(filename, [{ collection, schemaVersion: 1, migrationId: "archive-fixture",
    key: (r: Row) => r.id, loadRecords: () => [row("a")] }]);
  let race = false;
  const store = new SqliteStateCollection(filename, { ...options(value => {
    if (race) {
      race = false;
      queueMicrotask(() => execute(filename, "DELETE FROM state_rows WHERE collection='pipelines_archive' AND row_key='a'"));
    }
    return value as Row;
  }), collection });
  const held = await store.loadReadonlyAsync();
  store.boundedPatch(1, tx => tx.put(row("b")));
  race = true;
  await expect(store.loadReadonlyAsync()).rejects.toThrow("snapshot changed");
  expect(held).toEqual([row("a")]);
  expect(await store.loadReadonlyAsync()).toEqual([row("b")]);
}));

test.each(["archive", "live"])("validation sees a coherent clock when %s keys advance twice", source => fixture(async filename => {
  const collection = "pipelines_archive";
  initializeStateCollections(filename, [collection, "pipelines"].map(name => ({
    collection: name, schemaVersion: 1, migrationId: name, key: (r: Row) => r.id,
    loadRecords: () => [row("a"), row("b")],
  })));
  const peer = new Database(filename);
  const write = peer.query("UPDATE state_rows SET value_json=? WHERE collection=? AND row_key=?");
  const advance = (tag: string) => {
    for (const id of ["a", "b"]) write.run(JSON.stringify(row(id, tag)), source === "archive" ? collection : "pipelines", id);
  };
  let validating = false, armed = true;
  const store = new SqliteStateCollection(filename, { ...options(value => value as Row), collection,
    onIncrementalReadSnapshot: () => {
      if (!armed) return;
      armed = false;
      advance("first");
      validating = true;
    } });
  const query = Database.prototype.query;
  try {
    await store.loadReadonlyAsync();
    write.run(JSON.stringify(row("b", "start")), collection, "b");
    // Move both keys beyond the clock just read, before the final index lookup.
    Database.prototype.query = function (this: Database, sql: string) {
      if (validating && sql.includes("pipeline_evidence_changed")) {
        validating = false;
        advance("second");
      }
      return query.call(this, sql);
    } as typeof query;
    const pending = store.loadReadonlyAsync();
    if (source === "archive") await expect(pending).rejects.toThrow("snapshot changed");
    else expect(await pending).toEqual([row("a"), row("b", "start")]);
    expect(validating).toBe(false);
  } finally { Database.prototype.query = query; peer.close(); }
  if (source === "archive") expect(await store.loadReadonlyAsync()).toEqual([row("a", "second"), row("b", "second")]);
}));

test.each(["rewrite", "reinsert"])("deferred archive text follows its generation after %s at the same row revision", mode => fixture(async filename => {
  const collection = "pipelines_archive";
  const record = (tag: string) => ({ ...row("a", tag.repeat(700)), tag });
  initializeStateCollections(filename, [{ collection, schemaVersion: 1, migrationId: collection,
    key: (r: Row) => r.id, loadRecords: () => [record("old")] }]);
  const opts = { ...options(value => value as Row), collection, deferTextLongerThan: 512 };
  const reader = new SqliteStateCollection(filename, opts);
  const other = new SqliteStateCollection(filename, opts);
  const [held] = await reader.loadReadonlyAsync();
  expect(held!.nested.text).toBe(record("old").nested.text);
  const db = new Database(filename);
  try {
    if (mode === "reinsert") {
      db.exec("DELETE FROM state_rows WHERE collection='pipelines_archive'");
      expect(await other.loadReadonlyAsync()).toEqual([]);
      expect(() => JSON.stringify(held)).toThrow("snapshot changed");
      db.query("INSERT INTO state_rows(collection,row_key,row_order,row_revision,value_json,controller_active) VALUES('pipelines_archive','a',0,1,?,0)")
        .run(JSON.stringify(record("new")));
    } else {
      db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive'").run(JSON.stringify(record("new")));
    }
    expect(() => held!.nested.text).toThrow("snapshot changed");
    const [fresh] = await reader.loadReadonlyAsync();
    expect(fresh).toEqual(record("new"));
    expect(() => held!.nested.text).toThrow("snapshot changed");
    expect(JSON.parse(JSON.stringify(held))).toEqual(record("new"));
    expect(() => held!.nested.text).toThrow("snapshot changed");
  } finally { db.close(); }
}));
