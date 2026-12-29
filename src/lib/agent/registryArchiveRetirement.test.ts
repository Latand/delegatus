import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, normalizeRegistry, setAgentRegistryForTests } from "./registry";
import { registryRowKeys, registryRowProjection, SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { installRegistryArchive } from "./registryArchive";
import { databaseFileIdentity, DatabaseReplacedError } from "@/lib/state/currentDatabase";
import { backupsDue, runBackupPass } from "@/lib/state/durability";
import { minimumSqliteLibrary } from "@/lib/state/minimumSqlite.fixture";
import { pinnedPathsFor } from "@/lib/scanner";
import { archiveRetirementReport, GUARDED_ARCHIVE_DELETE, installArchiveRetirement, observeSupersededArchive, prepareRetirementDecision, publishRetirement, recordRetirementSample, retirementDiagnostics, retirementSampleSequence, RETIREMENT_GRACE_MS, RETIREMENT_PAGE_PAUSE_MS, retirementApproval, retirementApprovalFile, SUPERSEDED_ARCHIVE } from "./registryArchiveRetirement";
import { approveFixture, preservation, replayAnswers, RETIREMENT_NOW, retirementFixture } from "./registryArchiveRetirement.fixture";

const roots: string[] = [];
const handles: { close(): void }[] = [];
afterEach(() => {
  for (const handle of handles.splice(0).reverse()) handle.close();
  for (const root of roots.splice(0)) fs.rmSync(root,{ recursive: true,force: true });
});
function fixture(count = 40) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"archive-retirement-")); roots.push(root);
  const filename = retirementFixture(root,count);
  const db = new Database(filename); db.run("PRAGMA foreign_keys=ON"); handles.push(db);
  const store = new SqliteAgentRegistryStore(filename,{
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("retirement fixture must already be imported"); },
  }); handles.push(store);
  return { root,filename,db,store };
}
function eligible(db: Database) {
  const rows = archiveRetirementReport(db,null,RETIREMENT_NOW).collections;
  return { rows: rows.reduce((n,r) => n+r.eligibleRows,0),bytes: rows.reduce((n,r) => n+r.eligibleBytes,0) };
}
function child(filename: string, mode: string) {
  const version = new Database(":memory:");
  const minimum = String(version.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()?.version).startsWith("3.39."); version.close();
  const preload = minimum ? ["--preload",path.join(import.meta.dir,"../state/minimumSqlite.preload.ts")] : [];
  const env = minimum ? { ...process.env,LLV_MINIMUM_SQLITE_LIBRARY:minimumSqliteLibrary(),RETIREMENT_REQUIRE_MINIMUM:"1" } : { ...process.env };
  const worker = Bun.spawn([process.execPath,...preload,path.join(import.meta.dir,"registryArchiveRetirement.fixture.ts"),filename,mode],{ env,stdout: "pipe",stderr: "pipe" });
  return Promise.all([worker.exited,new Response(worker.stdout).text(),new Response(worker.stderr).text()]);
}

test("dry run is read-only, counts logical cold rows once, and requires a valid separate approval", () => {
  const { filename,db,store } = fixture();
  const before = preservation(db), changes = db.query("SELECT total_changes() AS n").get();
  const report = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
  expect(eligible(db).rows).toBeGreaterThan(1);
  expect(report.collections.reduce((n,r) => n+Number((r).logicalRows),0))
    .toBe((db.query("SELECT COUNT(*) AS n FROM registry_records").get() as { n: number }).n);
  expect(db.query("SELECT total_changes() AS n").get()).toEqual(changes);
  expect(store.prepareArchiveRetirement()).toBeUndefined();
  expect(store.retireSupersededArchive()).toBe(0);
  expect(fs.existsSync(retirementApprovalFile(filename))).toBe(false);
  expect(preservation(db)).toEqual(before);
  for (const value of [{}, { category: "B1" }, { category: "A",digest: "invalid" }]) {
    fs.writeFileSync(retirementApprovalFile(filename),JSON.stringify(value));
    expect(retirementApproval(db)).toBeNull();
    expect(store.prepareArchiveRetirement()).toBeUndefined();
  }
  approveFixture(filename); expect(retirementApproval(db)).not.toBeNull();
  const valid = JSON.parse(fs.readFileSync(retirementApprovalFile(filename),"utf8"));
  const legacy = { category: "A",digest: valid.digest,databaseIdentity: valid.databaseIdentity,
    graceMs: RETIREMENT_GRACE_MS,batchSize: 250,cycleBatches: 4 };
  fs.writeFileSync(retirementApprovalFile(filename),JSON.stringify(legacy));
  expect(store.prepareArchiveRetirement()).toBeUndefined();
  expect(store.retireSupersededArchive()).toBe(0);
  for (const patch of [
    { generation: undefined },{ ranges: [[1,802]] },{ scope: "recurring" },{ digest: "a".repeat(64) },
    { graceMs: 0 },{ batchSize: 251 },{ cycleBatches: 5 },{ databaseIdentity: "another-file" },
  ]) {
    fs.writeFileSync(retirementApprovalFile(filename),JSON.stringify({ ...valid,...patch }));
    expect(retirementApproval(db)).toBeNull();
  }
});

/** Rewrites an immutable version in place, as only a damaged or restored file could. */
function rewriteArchive(db: Database, sql: string) {
  db.transaction(() => {
    const guard = db.query<{ sql: string },[]>("SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_update'").get()!.sql;
    db.run("DROP TRIGGER registry_archive_immutable_update");
    db.run(sql);
    db.run(guard);
  })();
}

test("reports that differ only in live measurements share an approval digest", () => {
  const { filename,db,store } = fixture(8);
  approveFixture(filename);
  const report = (now = RETIREMENT_NOW) => archiveRetirementReport(db,databaseFileIdentity(filename),now);
  const before = report();
  db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error',?) WHERE collection='receipts' AND row_key='retention-launch-0'",["live edit ".repeat(4096)]);
  db.run(`INSERT INTO registry_rows(collection,row_key,value_json,row_order)
    VALUES ('heldDeliveries','live-delivery','{"state":"delivered","deliveredAt":"2026-10-01T00:00:00Z"}',0),
      ('deliveryOperationOwners','live-owner','{"terminalState":"delivered","settledAt":"2026-10-01T00:00:00Z","evidenceText":"live"}',0)`);
  store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW);
  db.run("INSERT INTO registry_archive_retirement_totals VALUES ('receipts',1,2)");
  const after = report(RETIREMENT_NOW+1000);
  for (const live of ["collections","observed","retired","B1","B2","pages"] as const) {
    expect(after[live],live).not.toEqual(before[live]);
  }
  expect(after.digest).toBe(before.digest);
});

test("every term an approval authorises changes its digest", () => {
  const { filename,db } = fixture(8);
  db.run(`INSERT INTO registry_archive VALUES (801,'receipts','former','"one"',1)`);
  const identity = databaseFileIdentity(filename);
  const report = (file = identity, batchSize = 250) => archiveRetirementReport(db,file,RETIREMENT_NOW,batchSize);
  const refuses = (reviewed: string) => {
    expect(() => publishRetirement(db,reviewed,RETIREMENT_NOW)).toThrow("report digest changed");
  };
  const first = report();
  expect(report("another-file").digest).not.toBe(first.digest);
  expect(report(identity,249).digest).not.toBe(first.digest);
  expect(() => publishRetirement(db,first.digest,RETIREMENT_NOW,249)).toThrow("report digest changed");

  // Same ID, size and every count: only the record's content differs.
  rewriteArchive(db,`UPDATE registry_archive SET value_json='"two"' WHERE id=801`);
  const edited = report();
  expect(edited.ranges).toEqual(first.ranges);
  expect(edited.collections).toEqual(first.collections);
  expect(edited.digest).not.toBe(first.digest);
  refuses(first.digest);

  db.run(`INSERT INTO registry_archive VALUES (802,'receipts','former','"one"',1)`);
  const wider = report();
  expect(wider.ranges).not.toEqual(edited.ranges);
  expect(wider.digest).not.toBe(edited.digest);
  refuses(edited.digest);
  expect(retirementApproval(db)).toBeNull();

  publishRetirement(db,null,RETIREMENT_NOW);
  const succeeded = report();
  expect(succeeded.catchUpDigest).toBe(wider.catchUpDigest);
  expect(succeeded.predecessor).not.toBe(wider.predecessor);
  expect(succeeded.digest).not.toBe(wider.digest);
  refuses(wider.digest);
  expect(retirementApproval(db)).toBeNull();
  publishRetirement(db,succeeded.digest,RETIREMENT_NOW);
  expect(retirementApproval(db)?.digest).toBe(succeeded.digest);
});

for (const cause of ["mapping","high-water mark"] as const) {
  test(`a record made ineligible by a ${cause} between report and approval is not retired`, async () => {
    const { filename,db } = fixture(8);
    const maximum = (order: number) => db.run("UPDATE registry_rows SET row_order=? WHERE collection='receipts' AND row_key='retention-launch-0'",[order]);
    maximum(901);
    db.run("INSERT INTO registry_archive VALUES (801,'receipts','listed','{}',1),(802,'receipts','protected','{}',900)");
    const protect = () => cause === "mapping" ? db.run("INSERT INTO registry_cold VALUES ('receipts','protected',802)") : maximum(10);
    const release = () => cause === "mapping" ? db.run("DELETE FROM registry_cold WHERE archive_id=802") : maximum(901);
    const report = () => archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
    const survivors = () => db.query("SELECT id FROM registry_archive WHERE id>=801 ORDER BY id").all();

    // Before the command regenerates its report: refused, nothing recorded.
    const reviewed = report().digest;
    protect();
    expect(() => publishRetirement(db,reviewed,RETIREMENT_NOW)).toThrow("report digest changed");
    expect(retirementApproval(db)).toBeNull();
    expect(fs.existsSync(retirementApprovalFile(filename))).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM registry_archive_members").get()).toEqual({ n:0 });

    // After its check and before the decision commits: listed, never retired.
    release();
    const commit = prepareRetirementDecision(db,report().digest,RETIREMENT_NOW);
    protect();
    commit();
    expect(db.query("SELECT id FROM registry_archive_members WHERE id>=801 ORDER BY id").all()).toEqual([{id:801},{id:802}]);
    expect(await child(filename,"observe")).toEqual([0,"",""]);
    release(); // Eligible again: this approval must not reach it any more.
    expect(await child(filename,"resume")).toEqual([0,"",""]);
    expect(survivors()).toEqual([{id:802}]);
  },30_000);
}

test("another writer gets a turn after every staging page and before every cleanup page", () => {
  const { filename,db } = fixture(8);
  db.run(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<599)
    INSERT INTO registry_archive(collection,row_key,value_json,row_order) SELECT 'receipts','old-'||i,'{}',0 FROM n`);
  const listed = eligible(db).rows;
  expect(Math.ceil(listed/250)).toBe(3);
  const peer = new Database(filename); handles.push(peer);
  peer.run("PRAGMA busy_timeout=0"); // One attempt: a page still holding the lock fails the case.
  const turns: number[] = [];
  const sleep = spyOn(Bun,"sleepSync").mockImplementation((ms) => {
    expect(ms).toBe(RETIREMENT_PAGE_PAUSE_MS);
    peer.transaction(() => {
      peer.run("INSERT OR REPLACE INTO registry_archive_retirement_state VALUES ('peer',?)",[turns.length]);
      turns.push(peer.query<{ n:number },[]>("SELECT COUNT(*) AS n FROM registry_archive_members").get()!.n);
    }).immediate();
  });
  try {
    approveFixture(filename);
    expect(turns.splice(0)).toEqual([250,500,listed]);
    approveFixture(filename); // Replaces the first list, then removes it.
    expect(turns).toEqual([listed+250,listed+500,2*listed,2*listed,2*listed-250,2*listed-500]);
  } finally { sleep.mockRestore(); }
  expect(db.query("SELECT COUNT(*) AS n FROM registry_archive_members").get()).toEqual({ n:listed });
});

test("grace, immutable mapped versions, high-water marks and atomic rollback are enforced", () => {
  const { filename,db,store } = fixture(); approveFixture(filename);
  const before = preservation(db), expected = eligible(db);
  const revision = db.query("SELECT * FROM registry_meta WHERE key='revision'").get();
  const journal = db.query("SELECT MAX(seq) AS n FROM registry_changes").get();
  const observation = store.prepareArchiveRetirement()!;
  expect(store.retireSupersededArchive(observation,RETIREMENT_NOW)).toBe(0);
  const live = db.query<{ id: number }, []>("SELECT archive_id AS id FROM registry_cold LIMIT 1").get()!.id;
  db.run("INSERT OR IGNORE INTO registry_archive_retirements VALUES (?,'fixture',0,0)",[live]);
  expect(() => db.run("DELETE FROM registry_archive WHERE id=?",[live])).toThrow("retained");
  expect(() => db.run("UPDATE registry_archive SET row_order=0 WHERE id=?",[live])).toThrow("immutable");
  db.run("DELETE FROM registry_archive_retirements WHERE id=?",[live]);
  installRegistryArchive(db); // Reopening an older installer cannot undo the guard.
  expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS-1)).toBe(0);
  db.run("CREATE TRIGGER refuse_retirement BEFORE DELETE ON registry_archive BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  expect(() => store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toThrow("fixture rollback");
  expect(eligible(db)).toEqual(expected);
  db.run("DROP TRIGGER refuse_retirement");
  expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toBe(expected.rows);
  expect(preservation(db)).toEqual(before);
  expect(db.query("SELECT * FROM registry_meta WHERE key='revision'").get()).toEqual(revision);
  expect(db.query("SELECT MAX(seq) AS n FROM registry_changes").get()).toEqual(journal);
  db.run("INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES ('receipts','high-water','{}',999999)");
  expect(archiveRetirementReport(db,null,RETIREMENT_NOW).collections.some(r => r.highWaterRows>0)).toBe(true);
  expect(observeSupersededArchive(db,retirementApproval(db)!)).toBeUndefined();
});

for (const withdraw of ["narrow","revoke"] as const) {
  test(`a paused wide publisher and a prepared page lose to ${withdraw} across restart`, async () => {
    const { filename,db,store } = fixture(8);
    db.run("INSERT INTO registry_archive VALUES (801,'receipts','first','{}',1),(802,'receipts','second','{}',900)");
    const maximum = (order: number) => db.run("UPDATE registry_rows SET row_order=? WHERE collection='receipts' AND row_key='retention-launch-0'",[order]);
    maximum(901);
    approveFixture(filename);
    const wide = store.prepareArchiveRetirement()!;
    store.retireSupersededArchive(wide,RETIREMENT_NOW);
    const report = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
    // Barrier after staging and before the publication transaction.
    const resume = prepareRetirementDecision(db,report.digest,RETIREMENT_NOW);
    maximum(10);
    if (withdraw === "narrow") approveFixture(filename);
    else publishRetirement(db,null);
    const decision = fs.readFileSync(retirementApprovalFile(filename),"utf8");
    maximum(901);
    expect(resume).toThrow("decision changed");
    expect(fs.readFileSync(retirementApprovalFile(filename),"utf8")).toBe(decision);
    expect(store.retireSupersededArchive(wide,RETIREMENT_NOW+RETIREMENT_GRACE_MS)).toBe(0);
    if (withdraw === "revoke") {
      expect(await child(filename,"resume")).toEqual([0,"",""]);
      expect(db.query("SELECT id FROM registry_archive WHERE id>=801 ORDER BY id").all()).toEqual([{id:801},{id:802}]);
      maximum(10);
      approveFixture(filename);
      maximum(901);
    }
    expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS)).toBe(0);
    expect(await child(filename,"observe")).toEqual([0,"",""]);
    expect(await child(filename,"resume")).toEqual([0,"",""]);
    expect(db.query("SELECT id FROM registry_archive WHERE id>=801").all()).toEqual([{id:802}]);
  },30_000);
}

test("a failed decision commit after marker replacement disables both generations across restart", async () => {
  const { filename,db,store } = fixture(8);
  approveFixture(filename);
  store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW);
  const previous = retirementApproval(db)!;
  const before = eligible(db);
  db.run("CREATE TABLE refusal (id INTEGER REFERENCES registry_archive(id) DEFERRABLE INITIALLY DEFERRED)");
  db.run(`CREATE TRIGGER refuse_decision AFTER INSERT ON registry_archive_decision
    BEGIN INSERT INTO refusal VALUES (-1); END`);
  expect(() => publishRetirement(db,null)).toThrow(/foreign key/i);
  if (db.inTransaction) db.exec("ROLLBACK");
  expect(db.query("SELECT generation FROM registry_archive_decision").get()).toEqual({ generation:previous.generation });
  expect(JSON.parse(fs.readFileSync(retirementApprovalFile(filename),"utf8")).active).toBe(false);
  expect(retirementApproval(db)).toBeNull();
  expect(await child(filename,"resume")).toEqual([0,"",""]);
  expect(eligible(db)).toEqual(before);
  db.run("DROP TRIGGER refuse_decision");
  approveFixture(filename);
  expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS)).toBe(0);
  expect(eligible(db)).toEqual(before);
});

for (const first of ["batch","withdrawal"]) for (const change of ["revoke","narrow"]) {
  test(`${change} and due 801/802 serialize across restart, first commit is ${first}`, async () => {
    const { filename,db,store } = fixture(8);
    db.run("PRAGMA busy_timeout=0");
    db.run("INSERT INTO registry_archive VALUES (801,'receipts','first','{}',1),(802,'receipts','second','{}',900)");
    const maximum = (order: number) => db.run("UPDATE registry_rows SET row_order=? WHERE collection='receipts' AND row_key='retention-launch-0'",[order]);
    maximum(901);
    approveFixture(filename);
    const page = store.prepareArchiveRetirement()!;
    store.retireSupersededArchive(page,RETIREMENT_NOW);
    if (change==="narrow") maximum(10);
    const reviewed = change==="narrow" ? archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW).digest : null;
    const withdraw = prepareRetirementDecision(db,reviewed,RETIREMENT_NOW);
    maximum(901);
    const ids = (connection: Database) => connection.query("SELECT id FROM registry_archive WHERE id IN (801,802) ORDER BY id").all();
    const both = [{id:801},{id:802}];
    expect(ids(db)).toEqual(both);
    const owner = store as unknown as { db: Database };
    const writer = owner.db;
    let blocked = 0;
    // Intercept the next statement on the actual writer after the first DELETE.
    owner.db = new Proxy(writer,{
      get(target,key) {
        if (key === "query" && target.inTransaction && !blocked && ids(target).length === 1) {
          expect(ids(target)).toEqual([{id:802}]);
          expect(ids(db)).toEqual(both);
          expect(withdraw).toThrow(/locked|busy/i);
          expect(retirementApproval(db)?.generation).toBe(page.generation);
          blocked++;
        }
        return Reflect.get(target,key);
      },
    });
    try {
      if (first === "withdrawal") withdraw();
      const count = store.retireSupersededArchive(page,RETIREMENT_NOW+RETIREMENT_GRACE_MS);
      expect(count).toBe(first === "batch" ? page.rows.length : 0);
      expect(blocked).toBe(first === "batch" ? 1 : 0);
      if (first === "batch") {
        expect(ids(db)).toEqual([]);
        withdraw();
      }
    } finally { owner.db = writer; }
    expect(retirementApproval(db)?.digest ?? null).toBe(reviewed);
    expect(await child(filename,"observe")).toEqual([0,"",""]);
    expect(await child(filename,"resume")).toEqual([0,"",""]);
    expect(ids(db)).toEqual(first === "batch" ? [] : change==="narrow" ? [{id:802}] : both);
  },30_000);
}

test("after approval the reaper refuses changed versions and retires only unchanged listed IDs across restarts", async () => {
  const { filename,db } = fixture(8);
  db.run(`INSERT INTO registry_archive VALUES (801,'receipts','early','"one"',1),
    (802,'receipts','late','"one"',1),(803,'receipts','unchanged','"one"',1)`);
  approveFixture(filename);
  const approved = db.query<{ id:number },[]>("SELECT id FROM registry_archive_members ORDER BY id").all().map(row => row.id);
  expect(approved.slice(-3)).toEqual([801,802,803]);
  db.run("INSERT INTO registry_archive VALUES (804,'receipts','later','{}',1)");
  const ids = () => db.query<{ id:number },[]>("SELECT id FROM registry_archive ORDER BY id").all().map(row => row.id);
  const before = ids();
  rewriteArchive(db,`UPDATE registry_archive SET value_json='"two"' WHERE id=801`);
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  expect(db.query("SELECT id FROM registry_archive_members WHERE id>=801 ORDER BY id").all()).toEqual([{id:802},{id:803}]);
  rewriteArchive(db,`UPDATE registry_archive SET value_json='"two"' WHERE id=802`);
  expect(await child(filename,"resume")).toEqual([0,"",""]);
  const survivors = new Set(ids());
  expect(before.filter(id => !survivors.has(id))).toEqual(approved.filter(id => id !== 801 && id !== 802));
  expect(db.query("SELECT id FROM registry_archive WHERE id>=801 ORDER BY id").all()).toEqual([{id:801},{id:802},{id:804}]);
  expect(db.query("SELECT COUNT(*) AS n FROM registry_archive_members").get()).toEqual({ n:0 });
},30_000);

test("a fresh reaper preserves later versions and versions excluded at approval by the order fence", async () => {
  const { filename,db } = fixture(8);
  db.run("INSERT INTO registry_archive(id,collection,row_key,value_json,row_order) VALUES (799,'receipts','protected','{}',900),(801,'receipts','listed','{}',1)");
  approveFixture(filename);
  db.run("INSERT INTO registry_archive(id,collection,row_key,value_json,row_order) VALUES (802,'receipts','later','{}',1)");
  db.run("UPDATE registry_rows SET row_order=901 WHERE collection='receipts' AND row_key='retention-launch-0'");
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  expect(db.query("SELECT id FROM registry_archive_members WHERE observed_at>=0 AND id>=799").all()).toEqual([{ id: 801 }]);
  for (const mode of ["resume","observe","resume"]) {
    expect(await child(filename,mode)).toEqual([0,"",""]);
    expect(db.query("SELECT id FROM registry_archive WHERE id>=799 ORDER BY id").all()).toEqual([{ id: 799 },{ id: 802 }]);
    expect(db.query("SELECT id FROM registry_archive_members WHERE observed_at>=0 AND id>=799").all()).toEqual([]);
  }
},30_000);

test("SIGKILL after the second committed batch resumes the durable ledger and preserves every replay class", async () => {
  const { filename,db } = fixture(160); approveFixture(filename,7);
  const expected = eligible(db), before = preservation(db), replay = await replayAnswers(filename,160);
  for (const name of ["pending","openOwners","uncertainOwners","openReceipts","switches","intents","compactions"] as const) expect(before[name].count).toBeGreaterThan(0);
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  expect((db.query("SELECT COUNT(*) AS n FROM registry_archive_members WHERE observed_at>=0").get() as { n: number }).n).toBe(expected.rows);
  const killed = await child(filename,"kill"); expect(killed[0]).toBe(137);
  expect(killed[2]).toBe("");
  const retired = db.query<{ n: number }, []>("SELECT SUM(retired) AS n FROM registry_archive_retirement_totals").get()!.n;
  expect(retired).toBe(14);
  expect((db.query("SELECT COUNT(*) AS n FROM registry_archive_members WHERE observed_at>=0").get() as { n: number }).n+retired).toBe(expected.rows);
  expect(preservation(db)).toEqual(before);
  expect(await child(filename,"complete")).toEqual([0,"",""]);
  expect(eligible(db)).toEqual({ rows: 0,bytes: 0 });
  expect(db.query("SELECT SUM(retired) AS rows,SUM(bytes) AS bytes FROM registry_archive_retirement_totals").get()).toEqual(expected);
  expect(preservation(db)).toEqual(before);
  expect(await replayAnswers(filename,160)).toEqual(replay);
  expect(await child(filename,"complete")).toEqual([0,"",""]);
  expect(db.query("SELECT SUM(retired) AS rows,SUM(bytes) AS bytes FROM registry_archive_retirement_totals").get()).toEqual(expected);
},60_000);

test("held lazy and projected views require a fresh snapshot after retirement", () => {
  const { filename,db,store } = fixture();
  const held = store.readOnlySnapshot().file;
  const projected = store.readOnlySnapshot().file;
  db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error','new version') WHERE collection='receipts' AND row_key='retention-launch-10'");
  while (store.archiveInactive(250)) { /* rearchive */ }
  approveFixture(filename);
  store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW);
  store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
  expect(() => held.receipts["retention-launch-10"]).toThrow(DatabaseReplacedError);
  expect(() => registryRowProjection(projected,{ id: "retirement-held",collection: "receipts",project: row => row.error })).toThrow(DatabaseReplacedError);
  expect(store.readOnlySnapshot().file.receipts["retention-launch-10"]!.error).toBe("new version");
});

test("restoring a backup expires an old mutable snapshot and keeps same-instance receipt reads available", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"retirement-restore-")); roots.push(root);
  const filename = retirementFixture(root,40);
  const registry = new AgentRegistry(path.join(root,"agent-registry.json"),undefined,undefined,{ sqliteMode: "sqlite",sqliteFilename: filename });
  handles.push(registry);
  const writer = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); } });
  handles.push(writer);
  const db = new Database(filename);
  const replacement = path.join(root,"replacement.sqlite");
  const old = registry.spawnReceiptForClientAttempt("retention-attempt-10")!;
  const held = registry.snapshot();
  const original = db.query<{ archive_id: number }, []>("SELECT archive_id FROM registry_cold WHERE collection='receipts' AND row_key='retention-launch-10'").get()!;
  try {
    db.run("VACUUM INTO ?",[replacement]);
    db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error','next version') WHERE collection='receipts' AND row_key='retention-launch-10'");
    while (writer.archiveInactive(250)) { /* rearchive the modified receipt */ }
    approveFixture(filename);
    writer.retireSupersededArchive(writer.prepareArchiveRetirement(),RETIREMENT_NOW);
    expect(writer.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toBeGreaterThan(0);
    expect(db.query("SELECT 1 FROM registry_archive WHERE id=?").get(original.archive_id)).toBeNull();
    expect(registry.readOnlySnapshot().receipts[old.launchId]!.error).toBe("next version");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  const former = path.join(root,"former.sqlite");
  for (const suffix of ["","-wal","-shm"]) {
    if (fs.existsSync(filename+suffix)) fs.renameSync(filename+suffix,former+suffix);
  }
  fs.renameSync(replacement,filename);
  expect(registry.spawnReceiptForClientAttempt("retention-attempt-10")).toEqual(old);
  for (let turn=0;turn<3;turn++) {
    expect(registry.readOnlySnapshot().receipts[old.launchId]).toEqual(old);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(() => held.receipts[old.launchId]).toThrow(DatabaseReplacedError);
});

test("one mismatched mapping or several protect a physical version exactly once", () => {
  const { filename,db,store } = fixture(8);
  const report = () => archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
  const before = report();
  const receipts = before.collections.find(row => row.collection==="receipts")!;
  db.run("INSERT INTO registry_archive VALUES (801,'receipts','former','{}',1)");
  expect(report().catchUpDigest).not.toBe(before.catchUpDigest);
  for (const key of ["alias-1","alias-2"]) {
    db.run("INSERT INTO registry_cold VALUES ('other',?,801)",[key]);
    const mapped = report();
    expect(mapped.catchUpDigest).toBe(before.catchUpDigest);
    expect(mapped.collections.find(row => row.collection==="receipts")).toEqual({
      ...receipts,liveArchiveBytes:receipts.liveArchiveBytes+2,
    });
  }
  approveFixture(filename);
  expect(store.prepareArchiveRetirement()!.rows.some(row => row.id===801)).toBe(false);
  expect(() => db.run("DELETE FROM registry_archive WHERE id=801")).toThrow("retained");
});

test("duplicate cold mappings share one archive fetch and stay readable after restart and retirement", () => {
  const { filename,db,store } = fixture(8);
  const duplicate = db.query<{ archive_id: number }, []>(
    "SELECT archive_id FROM registry_cold WHERE collection='receipts' AND row_key='retention-launch-5'").get()!.archive_id;
  db.run("UPDATE registry_cold SET archive_id=? WHERE collection='receipts' AND row_key='retention-launch-4'",[duplicate]);
  const projector = { id: "retirement-duplicate-receipt-launch",collection: "receipts" as const,project: (row: { launchId: string }) => row.launchId };
  const expected = registryRowProjection(store.readOnlySnapshot().file,projector);
  expect(expected).toHaveLength(8);
  expect(expected.map(([key]) => key)).toContain("retention-launch-4");

  store.close();
  handles.splice(handles.indexOf(store),1);
  const reopened = new SqliteAgentRegistryStore(filename,{
    initialSnapshot: () => { throw new Error("retirement fixture must already be imported"); },
    normalize: normalizeRegistry,
  }); handles.push(reopened);
  expect(registryRowProjection(reopened.readOnlySnapshot().file,projector)).toEqual(expected);

  approveFixture(filename);
  const observation = reopened.prepareArchiveRetirement()!;
  reopened.retireSupersededArchive(observation,RETIREMENT_NOW);
  reopened.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
  expect(registryRowProjection(reopened.readOnlySnapshot().file,projector)).toEqual(expected);
  expect(db.query("SELECT 1 FROM registry_archive WHERE id=?").get(duplicate)).not.toBeNull();
});

for (const invalidFirst of [true,false]) {
  test(`membership aliases normalize independently and pins survive retirement and reopen (invalid first: ${invalidFirst})`, () => {
    const { filename,db,store } = fixture(8);
    const canonical = "conversation_retention_4";
    const alias = "conversation_retention_5";
    const invalid = "invalid-membership";
    const pinnedPath = "/fixture/retained-membership.jsonl";
    db.transaction(() => {
      db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.generations',json_array(json_object('id','fixture-session','path',?,'createdAt','2026-10-01T00:00:00Z'))) WHERE collection='conversations' AND row_key=?",[pinnedPath,alias]);
      const json = JSON.stringify([{ kind: "flow",role: "builder",slot: "build",containerId: "fixture",createdAt: "2026-10-01T00:00:00Z" }]);
      const id = db.query<{ id: number }, [string,string]>(
        "INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES ('memberships',?,?,0) RETURNING id").get(canonical,json)!.id;
      const keys = invalidFirst ? [invalid,canonical,alias] : [canonical,alias,invalid];
      for (const [order,key] of keys.entries()) {
        db.run("INSERT INTO registry_rows VALUES ('memberships',?,?,?)",[key,json,order]);
        db.run("INSERT INTO registry_cold VALUES ('memberships',?,?)",[key,id]);
      }
    })();
    let reads = 0;
    const reader = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); },
      onRowPayloadRead: (collection,count) => { if (collection==="memberships") reads += count; } });
    handles.push(reader);
    const projector = { id: "retirement-member",collection: "memberships" as const,
      project: (rows: { conversationId: string }[]) => rows.map(row => row.conversationId) };
    const projected = (view: ReturnType<AgentRegistry["readOnlySnapshot"]>) => Object.fromEntries(registryRowProjection(view,projector));
    const expected = { [canonical]: [canonical],[alias]: [alias] };
    const cold = reader.readOnlySnapshot().file;
    reads = 0;
    expect(projected(cold)).toEqual(expected);
    expect(reads).toBe(1);
    expect(projected(cold)).toEqual(expected);
    expect(reads).toBe(1);
    expect(cold.memberships[invalid]).toBeUndefined();
    expect(cold.memberships[canonical]![0]!.conversationId).toBe(canonical);
    const verifyPins = () => {
      const registry = new AgentRegistry(path.join(path.dirname(filename),"agent-registry.json"),undefined,undefined,{ sqliteMode: "sqlite",sqliteFilename: filename });
      setAgentRegistryForTests(registry);
      try {
        expect(projected(registry.readOnlySnapshot())).toEqual(expected);
        expect(pinnedPathsFor(canonical)).toContain(pinnedPath);
      } finally { setAgentRegistryForTests(null); registry.close(); }
    };
    verifyPins();
    approveFixture(filename);
    store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW);
    expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toBeGreaterThan(0);
    expect(projected(reader.readOnlySnapshot().file)).toEqual(expected);
    verifyPins();
  });
}

test("settling a delivery batches archive replay and keeps earlier delivery and owner views pinned", () => {
  const { store } = fixture(1025);
  const before = store.readOnlySnapshot().file;
  const deliveries = [...registryRowKeys(before.heldDeliveries)];
  const owners = [...registryRowKeys(before.deliveryOperationOwners)];
  const id = "appended-delivery";
  const operationId = "appended-operation";
  const delivery = before.heldDeliveries["retention-delivery-0"]!;
  const owner = before.deliveryOperationOwners[delivery.command.operationId]!;
  const command = { ...delivery.command, operationId };
  store.mutate(file => {
    file.heldDeliveries[id] = { ...delivery, command, id, clientMessageId: id };
    file.deliveryOperationOwners[operationId] = { ...owner, command, deliveryId: id, clientMessageId: id };
  }, false);
  const pending = store.readOnlySnapshot().file;
  store.mutate(file => {
    const at = "2026-10-04T00:00:00.000Z";
    Object.assign(file.heldDeliveries[id]!, { state: "delivered", deliveredAt: at });
    Object.assign(file.deliveryOperationOwners[operationId]!, { terminalState: "delivered", settledAt: at });
  }, false);

  // Count actual iterator results consumed by a synchronous snapshot.
  // A yield per retained header alone would exceed this bound.
  const replay = store as unknown as { refreshSnapshotSteps(): Generator<void, unknown> };
  const refresh = replay.refreshSnapshotSteps.bind(store);
  let steps = 0;
  const probe = spyOn(replay, "refreshSnapshotSteps").mockImplementation(() => {
    const iterator = refresh();
    const next = iterator.next.bind(iterator);
    iterator.next = () => { steps++; return next(); };
    return iterator;
  });
  try {
    const settled = store.readOnlySnapshot().file;
    expect(registryRowKeys(before.heldDeliveries)).toEqual(deliveries);
    expect(registryRowKeys(before.deliveryOperationOwners)).toEqual(owners);
    expect(before.heldDeliveries[id]).toBeUndefined();
    expect(before.deliveryOperationOwners[operationId]).toBeUndefined();
    expect(pending.heldDeliveries[id]!.state).toBe("held");
    expect(pending.deliveryOperationOwners[operationId]!.terminalState).toBeNull();
    expect(registryRowKeys(settled.heldDeliveries)).toEqual([...deliveries, id]);
    expect(registryRowKeys(settled.deliveryOperationOwners)).toEqual([...owners, operationId]);
    expect(settled.heldDeliveries[id]!.state).toBe("delivered");
    expect(settled.deliveryOperationOwners[operationId]!.terminalState).toBe("delivered");
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(1024);
  } finally { probe.mockRestore(); }
}, 30_000);

test("hot replay keeps frozen views separate across edits and same-size key changes", () => {
  const { store } = fixture(8);
  const { conversations } = store.readOnlySnapshot().file;
  const first = conversations.conversation_retention_0!.id;
  const second = conversations.conversation_retention_1!.id;
  const aliases = () => store.readOnlySnapshot().file.conversationAliases;
  const memo = () => (store as unknown as {
    readerViews: { rows: Map<string, Map<string, unknown>> };
  }).readerViews.rows.get("conversationAliases")!;
  store.mutate(file => { file.conversationAliases.conversation_old = first; }, false);
  const pinned = aliases();
  const cached = memo();
  store.mutate(file => { file.conversationAliases.conversation_old = second; }, false);
  const changed = aliases();
  expect(memo()).toBe(cached);
  store.mutate(file => {
    delete file.conversationAliases.conversation_old;
    file.conversationAliases.conversation_new = first;
  }, false);
  const latest = aliases();
  expect([...memo().keys()]).toEqual(["conversation_new"]);
  expect(pinned).toEqual({ conversation_old: first });
  expect(changed).toEqual({ conversation_old: second });
  expect(latest).toEqual({ conversation_new: first });
  for (const view of [pinned, changed, latest]) expect(Object.isFrozen(view)).toBe(true);
});

test("appended receipt versions share one prefix, roll over and replay replacements in order", async () => {
  const { store, filename } = fixture(8);
  const original = store.readOnlySnapshot().file;
  const receipt = original.receipts["retention-launch-5"]!;
  const keys = [...registryRowKeys(original.receipts)];
  const index = () => (store as unknown as { coldViewCache: {
    coldIds: Map<string, { prefix?: object; size: number; keys(): Iterable<string> }>;
  } }).coldViewCache.coldIds.get("receipts")!;
  const prefix = index();
  const append = (from: number, count: number) => {
    store.mutate(file => {
      for (let i = from; i < from + count; i++) {
        const launchId = "added-" + i;
        keys.push(launchId);
        file.receipts[launchId] = { ...receipt, launchId, clientAttemptId: "attempt-" + i };
      }
    }, false);
    const view = store.readOnlySnapshot().file;
    expect(registryRowKeys(view.receipts)).toEqual(keys);
    expect(view.receipts[keys.at(-1)!]!.launchId).toBe(keys.at(-1)!);
    return view;
  };
  const first = append(0, 1);
  const firstIndex = index();
  expect(firstIndex.prefix).toBe(prefix);
  const projector = { id: "version-append", collection: "receipts" as const, project: (row: { launchId: string }) => row.launchId };
  const atLimit = append(1, 511);
  expect(registryRowProjection(atLimit, projector).map(([,id]) => id)).toEqual(keys);
  expect(index().prefix).toBe(prefix);
  expect(index().size).toBe(prefix.size + 512);
  expect([...index().keys()].slice(-2)).toEqual(["added-510", "added-511"]);
  const rolled = append(512, 1);
  expect(index().prefix).toBeUndefined();
  expect(index().size).toBe(prefix.size + 513);
  expect(firstIndex.size).toBe(prefix.size + 1);
  expect(original.receipts["added-0"]).toBeUndefined();
  expect(first.receipts["added-1"]).toBeUndefined();
  expect(registryRowProjection(rolled, projector).map(([,id]) => id)).toEqual(keys);
  append(513, 1);
  store.mutate(file => { file.receipts["added-513"]!.error = "updated"; }, false);
  const replaced = store.readOnlySnapshot().file;
  expect(index().prefix).toBeUndefined();
  expect(replaced.receipts["added-513"]!.error).toBe("updated");
  expect(registryRowKeys(replaced.receipts)).toEqual(keys);
  const [exit, output] = await child(filename, "receipt-versions");
  expect(exit).toBe(0);
  expect(JSON.parse(output)).toEqual({ keys, error: "updated" });
}, 60_000);

test("a peer observation preserves the warm writer source without walking cold keys", () => {
  const { filename,store,db } = fixture(2401);
  const reader = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("already imported"); } });
  handles.push(reader);
  approveFixture(filename);
  reader.snapshot();
  const warm = reader.snapshot();
  const cache = reader as unknown as {
    writerSnapshotCache: { source: object; stamp: string; rowCount: number };
    coldViewCache: { coldIds: Map<string, Map<string, number>> };
  };
  const { source, stamp, rowCount } = cache.writerSnapshotCache;
  expect(rowCount).toBeLessThan(8192);
  const keys = cache.coldViewCache.coldIds.get("receipts")!;
  expect(keys.size).toBeGreaterThan(2000);
  const visits = spyOn(keys,"has");
  try {
    expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW)).toBe(0);
    expect(reader.snapshot().revision).toBe(warm.revision);
    expect(visits).not.toHaveBeenCalled();
    expect(cache.writerSnapshotCache.source).toBe(source);
    expect(cache.writerSnapshotCache.stamp).not.toBe(stamp);
  } finally { visits.mockRestore(); }
  db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error','peer edit') WHERE collection='receipts' AND row_key='retention-launch-10'");
  expect(reader.snapshot().file.receipts["retention-launch-10"]!.error).toBe("peer edit");
  expect(cache.writerSnapshotCache.source).not.toBe(source);
},30_000);

test("observation and retirement preserve the snapshot without visiting retained order or payloads", async () => {
  const { filename,store,db } = fixture(2401);
  let payloads = 0;
  const reader = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); },
    onRowPayloadRead: (_collection,count) => { payloads += count; } });
  handles.push(reader);
  const initial = await reader.prepareReadOnlySnapshot(undefined,{ recoveryIndexes: false });
  const journal = () => db.query("SELECT MAX(seq) AS last FROM registry_changes").get();
  const before = journal();
  const prepared = (reader as unknown as { preparedReader: SqliteAgentRegistryStore }).preparedReader;
  const orders = spyOn(prepared as unknown as { orderedKeysSteps: () => Generator }, "orderedKeysSteps");
  payloads = 0;
  approveFixture(filename);
  expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW)).toBe(0);
  expect(journal()).toEqual(before);
  const observed = reader.readOnlySnapshot();
  expect(observed.file).toBe(initial.file);
  expect(observed.revision).toBe(initial.revision);
  expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toBeGreaterThan(0);
  expect((await reader.prepareReadOnlySnapshot(undefined,{ recoveryIndexes: false })).file).toBe(initial.file);
  expect(journal()).toEqual(before);
  expect(orders).not.toHaveBeenCalled();
  expect(payloads).toBe(0);
  orders.mockRestore();
  db.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error','raw edit') WHERE collection='receipts' AND row_key='retention-launch-10'");
  expect(reader.readOnlySnapshot().file.receipts["retention-launch-10"]!.error).toBe("raw edit");
},30_000);

test("the usual hourly pass backs up committed retirement with the same logical revision", async () => {
  const { root,filename,db,store } = fixture();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const name = "agent-registry.sqlite";
  const revisions = new Map<string,string>();
  const at = (elapsed: number) => new Date(RETIREMENT_NOW+elapsed);
  const pass = async (elapsed: number) => (await runBackupPass(root,revisions,{ now: at(elapsed),freeBytes: () => Number.MAX_SAFE_INTEGER })).get(name);
  const first = await pass(0);
  expect(first?.state).toBe("taken");
  if (first?.state !== "taken") throw new Error("missing first backup");
  const revision = store.revision();
  approveFixture(filename);
  expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW)).toBe(0);
  expect(backupsDue(root,revisions,at(RETIREMENT_GRACE_MS))).toEqual([]);
  expect((await pass(RETIREMENT_GRACE_MS))?.state).toBe("unchanged");
  const retired = store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS);
  expect(retired).toBe(76);
  expect(store.revision()).toBe(revision);
  expect(backupsDue(root,revisions,at(RETIREMENT_GRACE_MS-1))).toEqual([]);
  expect(backupsDue(root,revisions,at(RETIREMENT_GRACE_MS))).toEqual([name]);
  const second = await pass(RETIREMENT_GRACE_MS);
  expect(second?.state).toBe("taken");
  if (second?.state !== "taken") throw new Error("missing retirement backup");
  // A page copy keeps free pages. Check the actual rows in both snapshots.
  function archiveRows(file: string) {
    const copy = new Database(file,{ readonly: true });
    try { return copy.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM registry_archive").get()!.n; }
    finally { copy.close(); }
  }
  expect(archiveRows(second.file)).toBe(archiveRows(first.file)-retired);
  expect((await pass(2*RETIREMENT_GRACE_MS))?.state).toBe("unchanged");
});

test("reports superseded payloads protected by the high-water fence, including archive-only collections", () => {
  const { filename,db } = fixture(8);
  const before = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
  const receipts = before.collections.find(row => row.collection==="receipts")!;
  const payloads = ['{"note":"é"}','{"note":"☀"}'];
  for (const [order,payload] of payloads.entries()) {
    db.run("INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES ('receipts',?,?,?)",[`protected-${order}`,payload,900+order]);
  }
  db.run("INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES ('archive-only','former','{}',0)");
  const report = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
  expect(report.catchUpDigest).toBe(before.catchUpDigest);
  expect(report.collections.find(row => row.collection==="receipts")).toEqual({ ...receipts,
    supersededRows: receipts.supersededRows+2,
    supersededBytes: receipts.supersededBytes+payloads.reduce((sum,payload) => sum+Buffer.byteLength(payload),0),
    highWaterRows: receipts.highWaterRows+2 });
  expect(report.collections.find(row => row.collection==="archive-only")).toMatchObject({
    logicalRows: 0,coldRows: 0,liveArchiveBytes: 0,supersededRows: 1,supersededBytes: 2,eligibleRows: 0,eligibleBytes: 0,highWaterRows: 1 });
});

test("sparse AUTOINCREMENT history counts retained rows and resumes across a process restart", async () => {
  const { filename,db } = fixture();
  db.run("DELETE FROM registry_cold");
  db.run("DROP TRIGGER registry_archive_immutable_delete");
  db.run("DELETE FROM registry_archive");
  db.run("DELETE FROM registry_rows");
  db.run("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('receipts','current','{}',10)");
  const archive = db.query("INSERT INTO registry_archive(id,collection,row_key,value_json,row_order) VALUES (?,'receipts',?,'{}',10)");
  const mapping = db.query("INSERT INTO registry_cold(collection,row_key,archive_id) VALUES ('receipts',?,?)");
  db.transaction(() => {
    for (let n=0;n<2_000;n++) {
      const id=20_000_000+n*1_000_000, key=`mapped-${n}`;
      archive.run(id,key); mapping.run(key,id);
    }
    db.query("INSERT INTO registry_archive(id,collection,row_key,value_json,row_order) VALUES (?,'receipts','eligible','{}',1)").run(2_020_000_000);
  })();
  installArchiveRetirement(db);
  approveFixture(filename);

  const page = observeSupersededArchive(db,retirementApproval(db)!)!;
  expect(page.rows.map(r => r.id)).toEqual([2_020_000_000]);
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  expect(db.query("SELECT id FROM registry_archive_members WHERE observed_at>=0").all()).toEqual([{ id: 2_020_000_000 }]);
  expect(db.query("SELECT COUNT(*) AS n FROM registry_archive").get()).toEqual({ n: 2_001 });
});

test("revoking approval during writer admission or after a committed batch stops further work", async () => {
  const { filename,db } = fixture(); approveFixture(filename,1);
  const registry = new AgentRegistry(path.join(path.dirname(filename),"agent-registry.json"),undefined,undefined,{ sqliteMode: "sqlite",sqliteFilename: filename }); handles.push(registry);
  const original = registry.deliveryWrite.bind(registry);
  const before = db.query("SELECT * FROM registry_archive_retirement_state").all();
  const admission = spyOn(registry,"deliveryWrite").mockImplementation(async (label,write) => {
    publishRetirement(db,null); return original(label,write);
  });
  expect(await registry.retireSupersededArchive()).toBe(0);
  expect(db.query("SELECT * FROM registry_archive_retirement_state").all()).toEqual(before);
  admission.mockRestore(); approveFixture(filename,1);
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  db.run("UPDATE registry_archive_members SET observed_at=0 WHERE observed_at IS NOT NULL");
  const afterBatch = spyOn(registry,"deliveryWrite").mockImplementation(async (label,write) => {
    const result = await original(label,write); publishRetirement(db,null); return result;
  });
  try { expect(await registry.retireSupersededArchive()).toBe(1); }
  finally { afterBatch.mockRestore(); }
});


test("mapped and high-water versions cannot retire after observation, and a missing guard fails closed", () => {
  const { filename,db,store } = fixture(); approveFixture(filename);
  const observation = store.prepareArchiveRetirement()!;
  const candidate = observation.rows[0]!;
  db.run("INSERT INTO registry_cold(collection,row_key,archive_id) VALUES ('damaged','identity',?)",[candidate.id]);
  store.retireSupersededArchive(observation,RETIREMENT_NOW);
  expect(db.query("SELECT id FROM registry_archive_members WHERE id=?").get(candidate.id)).toBeNull();
  db.run("INSERT OR IGNORE INTO registry_archive_retirements VALUES (?,'damaged',0,0)",[candidate.id]);
  expect(() => db.run("DELETE FROM registry_archive WHERE id=?",[candidate.id])).toThrow("retained");
  store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
  expect(db.query("SELECT id FROM registry_archive WHERE id=?").get(candidate.id)).not.toBeNull();
  db.run("INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES ('no-current-rows','orphan','{}',7)");
  const high = Number(db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()?.id);
  db.run("INSERT INTO registry_archive_retirements VALUES (?,'no-current-rows',2,0)",[high]);
  expect(() => db.run("DELETE FROM registry_archive WHERE id=?",[high])).toThrow("retained");
  const state = db.query("SELECT * FROM registry_archive_retirement_state").all();
  db.run("DROP TRIGGER registry_archive_immutable_delete");
  expect(() => store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW)).toThrow("guard is not installed");
  expect(db.query("SELECT * FROM registry_archive_retirement_state").all()).toEqual(state);
});

test("fragmented membership pages allow peer progress and exhaustion takes no writer", async () => {
  const { root,filename,db,store } = fixture(8);
  const archive = db.query("INSERT INTO registry_archive VALUES (?,'receipts',?,'{}',1)");
  const map = db.query("INSERT INTO registry_cold VALUES ('receipts',?,?)");
  db.transaction(() => {
    for (let n=0;n<2003;n++) {
      const id = 10000+n*2;
      archive.run(id,`old-${n}`);
      archive.run(id+1,`current-${n}`);
      map.run(`current-${n}`,id+1);
    }
  })();
  const registry = new AgentRegistry(path.join(root,"agent-registry.json"),undefined,undefined,{ sqliteMode:"sqlite",sqliteFilename:filename });
  handles.push(registry);
  const report = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
  expect(report.ranges.length).toBeGreaterThan(2000);
  const abandoned = prepareRetirementDecision(db,report.digest,RETIREMENT_NOW);
  expect(store.prepareArchiveRetirement()).toBeUndefined();
  approveFixture(filename);
  expect(abandoned).toThrow("decision changed");
  expect(db.query("SELECT COUNT(DISTINCT generation) AS n FROM registry_archive_members").get()).toEqual({n:1});
  const expected = eligible(db).rows;
  const start = retirementSampleSequence();
  const reader = new Database(filename,{readonly:true}); handles.push(reader);
  reader.exec("BEGIN");
  const count = () => reader.query("SELECT COUNT(*) AS n FROM registry_archive WHERE id>=10000").get();
  expect(count()).toEqual({n:4006});
  const original = registry.deliveryWrite.bind(registry);
  let commits = 0;
  const admissions = spyOn(registry,"deliveryWrite").mockImplementation(async (label,write) => {
    const result = await original(label,write);
    db.transaction(() => db.run("INSERT OR REPLACE INTO registry_archive_retirement_state VALUES ('peer',?)",[++commits])).immediate();
    return result;
  });
  try {
    for (const size of [2000,expected-2000]) {
      expect(store.prepareArchiveRetirement()!.rows).toHaveLength(size);
      expect(await registry.retireSupersededArchive()).toBe(0);
    }
    db.run("UPDATE registry_archive_members SET observed_at=0");
    let removed = 0;
    for (let cycle=0;cycle<3;cycle++) removed += await registry.retireSupersededArchive();
    expect(removed).toBe(expected);
    const samples = retirementDiagnostics(start);
    expect(samples.records).toHaveLength(commits);
    expect(samples.records.every(row => row.observed<=2000 && row.due<=250 && !row.failed)).toBe(true);
    expect(samples.records.reduce((n,row) => n+row.due,0)).toBe(expected);
    expect(count()).toEqual({n:4006});
    reader.exec("COMMIT");
    expect(count()).toEqual({n:2003});
    expect(store.prepareArchiveRetirement()).toBeUndefined();
    expect(await registry.retireSupersededArchive()).toBe(0);
    expect(admissions).toHaveBeenCalledTimes(commits);
    expect(retirementSampleSequence()).toBe(samples.sequence);
  } finally { admissions.mockRestore(); }
},30_000);

test("a contended admission records the wait separately and a rollback gets one failed sample", async () => {
  const { root,filename,db } = fixture(8);
  const registry = new AgentRegistry(path.join(root,"agent-registry.json"),undefined,undefined,{ sqliteMode:"sqlite",sqliteFilename:filename });
  handles.push(registry);
  approveFixture(filename);
  const store = (registry as unknown as { sqliteStore:{ tryBeginWrite():boolean } }).sqliteStore;
  const attempt = store.tryBeginWrite.bind(store);
  const start = retirementSampleSequence();
  db.exec("BEGIN IMMEDIATE");
  const barrier = spyOn(store,"tryBeginWrite").mockImplementation(() => {
    const acquired = attempt();
    if (!acquired && db.inTransaction) db.exec("ROLLBACK");
    return acquired;
  });
  try {
    expect(await registry.retireSupersededArchive()).toBe(0);
    expect(barrier).toHaveBeenCalledTimes(2);
  } finally { barrier.mockRestore(); }
  db.run("UPDATE registry_archive_members SET observed_at=0");
  db.run("CREATE TRIGGER refuse_batch BEFORE DELETE ON registry_archive BEGIN SELECT RAISE(ABORT,'rollback batch'); END");
  await expect(registry.retireSupersededArchive()).rejects.toThrow("rollback batch");
  const { records } = retirementDiagnostics(start);
  expect(records).toHaveLength(2);
  expect(records[0]!.waitMs).toBeGreaterThan(0);
  expect(records[0]!.failed).toBe(false);
  expect(records[1]).toMatchObject({failed:true,due:1,retired:0});
  expect(records.every(row => row.transactionMs>=0)).toBe(true);
  db.run("DROP TRIGGER refuse_batch");
  expect(await registry.retireSupersededArchive()).toBeGreaterThan(0);
});

test("diagnostics retain the last 1024 admissions and use nearest-rank transaction p99", () => {
  const start = retirementSampleSequence();
  for (let n=1;n<=1025;n++) recordRetirementSample({ waitMs:5000,transactionMs:n,failed:false,observed:0,due:0,retired:0 });
  const result = retirementDiagnostics(start);
  expect(result.records).toHaveLength(1024);
  expect(result.dropped).toBe(1);
  expect(result.records[0]!.sequence).toBe(start+2);
  expect(result.p99Ms).toBe(1015);
  expect(retirementDiagnostics(result.sequence).p99Ms).toBeNull();
});

test("the real controller admits at most four transactions and 1000 retirements per cycle", async () => {
  const { filename,db } = fixture(600); approveFixture(filename);
  expect(await child(filename,"observe")).toEqual([0,"",""]);
  db.run("UPDATE registry_archive_members SET observed_at=0 WHERE observed_at IS NOT NULL");
  const registry = new AgentRegistry(path.join(path.dirname(filename),"agent-registry.json"),undefined,undefined,{ sqliteMode: "sqlite",sqliteFilename: filename }); handles.push(registry);
  const pending = (db.query("SELECT COUNT(*) AS n FROM registry_archive_members WHERE observed_at>=0").get() as { n: number }).n;
  expect(pending).toBeGreaterThan(1000);
  const start = retirementSampleSequence();
  expect(await registry.retireSupersededArchive()).toBe(1000);
  const samples = retirementDiagnostics(start);
  expect(samples.records).toHaveLength(4);
  expect(samples.records.every(row => !row.failed && row.waitMs>=0)).toBe(true);
  expect(samples.p99Ms).toBe(Math.max(...samples.records.map(row => row.transactionMs)));
  expect((db.query("SELECT COUNT(*) AS n FROM registry_archive_members WHERE observed_at>=0").get() as { n: number }).n).toBe(pending-1000);
  expect(await registry.retireSupersededArchive()).toBe(pending-1000);
});


test("4154 grant-interleavings", async () => {
  const kinds = ["revoke","narrow","missing file","false file","stale file"] as const;
  const points = ["before observation","between observation and due","prepared before write",
    "between 801/802, batch first","between 801/802, withdrawal first","after restart"] as const;
  // The old generation is observed one grace before NOW and falls due exactly at NOW.
  // Any observation after a withdrawal is later, so no new consent is due in phase 1.
  const O1 = RETIREMENT_NOW-RETIREMENT_GRACE_MS, W = O1+1, L1 = O1+RETIREMENT_GRACE_MS;
  const matrix: string[] = [];
  for (const kind of kinds) for (const point of points) {
    const setup = fixture(8);
    const { filename,db } = setup;
    let store = setup.store;
    const maximum = (order: number) => db.run("UPDATE registry_rows SET row_order=? WHERE collection='receipts' AND row_key='retention-launch-0'",[order]);
    maximum(901);
    db.run("DROP TRIGGER registry_archive_immutable_delete");
    db.run(`DELETE FROM registry_archive AS a WHERE ${SUPERSEDED_ARCHIVE}`);
    db.run(GUARDED_ARCHIVE_DELETE);
    db.run("INSERT INTO registry_archive VALUES (799,'receipts','protected','{}',950),(801,'receipts','first','{}',1),(802,'receipts','second','{}',900)");
    const ids = () => db.query("SELECT id FROM registry_archive WHERE id IN (799,801,802) ORDER BY id").all();
    const marker = () => fs.readFileSync(retirementApprovalFile(filename),"utf8");
    approveFixture(filename,1);
    const stale = marker();
    approveFixture(filename,1);
    const g1 = retirementApproval(db)!;
    expect(db.query("SELECT id FROM registry_archive_members WHERE generation=? ORDER BY id").all(g1.generation)).toEqual([{id:801},{id:802}]);
    const withdraw = () => {
      if (kind === "revoke") publishRetirement(db,null);
      else if (kind === "narrow") { maximum(10); approveFixture(filename,1); maximum(901); }
      else if (kind === "missing file") fs.rmSync(retirementApprovalFile(filename));
      else if (kind === "false file") fs.writeFileSync(retirementApprovalFile(filename),JSON.stringify({ ...JSON.parse(marker()),digest:"f".repeat(64) }));
      else fs.writeFileSync(retirementApprovalFile(filename),stale);
    };
    // Phase 1: the withdrawal at its point, then every write the old generation could still reach.
    if (point === "before observation") {
      withdraw();
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),W)).toBe(0);
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    } else if (point === "between observation and due") {
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),O1)).toBe(0);
      withdraw();
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),W)).toBe(0);
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    } else if (point === "prepared before write") {
      const page = store.prepareArchiveRetirement()!;
      expect(page.generation).toBe(g1.generation);
      expect(page.rows.map(row => row.id)).toEqual([801,802]);
      withdraw();
      expect(store.retireSupersededArchive(page,O1)).toBe(0);
      expect(db.query("SELECT COUNT(*) AS n FROM registry_archive_members WHERE generation=? AND observed_at IS NOT NULL").get(g1.generation)).toEqual({n:0});
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    } else if (point === "between 801/802, batch first") {
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),O1)).toBe(0);
      expect(store.retireSupersededArchive(undefined,L1)).toBe(1);
      expect(ids()).toEqual([{id:799},{id:802}]);
      withdraw();
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    } else if (point === "between 801/802, withdrawal first") {
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),O1)).toBe(0);
      withdraw();
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    } else {
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),O1)).toBe(0);
      store = new SqliteAgentRegistryStore(filename,{
        normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("retirement fixture must already be imported"); },
      }); handles.push(store);
      withdraw();
      expect(await child(filename,"observe")).toEqual([0,"",""]);
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),L1)).toBe(0);
    }
    const committed = point === "between 801/802, batch first";
    const kept = committed ? [{id:799},{id:802}] : [{id:799},{id:801},{id:802}];
    // The old generation is blocked in this process and in a new one.
    expect(retirementApproval(db)?.generation ?? null).not.toBe(g1.generation);
    expect(store.retireSupersededArchive(undefined,L1,0,g1.generation)).toBe(0);
    expect(await child(filename,"observe")).toEqual([0,"",""]);
    expect(ids()).toEqual(kept);
    // Phase 2: a renewed consent for 801 alone counts its full grace from its own observation.
    maximum(10); approveFixture(filename,1); maximum(901);
    const g3 = retirementApproval(db)!;
    expect(g3.generation).not.toBe(g1.generation);
    expect(db.query("SELECT id FROM registry_archive_members WHERE generation=? ORDER BY id").all(g3.generation)).toEqual(committed ? [] : [{id:801}]);
    expect(await child(filename,"observe")).toEqual([0,"",""]);
    if (!committed) expect(db.query("SELECT observed_at FROM registry_archive_members WHERE generation=? AND id=801").get(g3.generation)).toEqual({observed_at:RETIREMENT_NOW});
    // The old observation would be due here; the new one is not.
    expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW+RETIREMENT_GRACE_MS-1)).toBe(0);
    expect(ids()).toEqual(kept);
    expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1,0,g1.generation)).toBe(0);
    expect(await child(filename,"resume")).toEqual([0,"",""]);
    // Positive control: only the allowed 801 retires, 799 and 802 stay.
    expect(ids()).toEqual([{id:799},{id:802}]);
    expect(db.query("SELECT SUM(retired) AS n FROM registry_archive_retirement_totals").get()).toEqual({n:1});
    matrix.push(`${kind} | ${point} | 801 by ${committed ? "earlier commit" : "renewed consent after full grace"} | 799,802 kept | old generation blocked`);
  }
  console.log(`4154 grant-interleavings matrix ${matrix.length} cases\n${matrix.join("\n")}`);
  expect(matrix).toHaveLength(30);
},600_000);
