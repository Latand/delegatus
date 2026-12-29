import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RETIREMENT_NOW, retirementFixture } from "../src/lib/agent/registryArchiveRetirement.fixture";
import { GUARDED_ARCHIVE_DELETE, RETIREMENT_GRACE_MS, SUPERSEDED_ARCHIVE, archiveRetirementReport, retirementApproval, retirementApprovalFile } from "../src/lib/agent/registryArchiveRetirement";
import { databaseFileIdentity } from "../src/lib/state/currentDatabase";
import { normalizeRegistry } from "../src/lib/agent/registry";
import { SqliteAgentRegistryStore } from "../src/lib/agent/sqliteRegistryStore";
import { minimumSqliteLibrary } from "../src/lib/state/minimumSqlite.fixture";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root,{ recursive: true,force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"retirement-cli-")); roots.push(root);
  const filename = retirementFixture(root,8);
  for (const name of ["home","config","tmp"]) fs.mkdirSync(path.join(root,name));
  return { root,filename };
}
async function run(root: string, args: string[], explicit = true, now = RETIREMENT_NOW, kill?: string) {
  const env = { ...process.env,RETIREMENT_FIXTURE_TIME: String(now),RETIREMENT_KILL: kill,HOME: path.join(root,"home"),XDG_CONFIG_HOME: path.join(root,"config"),
    LLV_STATE_DIR: root,TMPDIR: path.join(root,"tmp"),LLV_STATE_OWNER: undefined,LLV_AGENT_REGISTRY_SQLITE: explicit ? "sqlite" : undefined,DELEGATUS_AGENT_REGISTRY_SQLITE: undefined,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9" };
  const probe = new Database(":memory:");
  const minimum = probe.query<{ v: string },[]>("SELECT sqlite_version() AS v").get()!.v.startsWith("3.39.");
  probe.close();
  const preload = minimum ? ["--preload","./src/lib/state/minimumSqlite.preload.ts"] : [];
  const child = Bun.spawn([process.execPath,...preload,"--preload","./scripts/registry-archive-retirement.preload.ts","scripts/registry-archive-retirement.ts",...args],{
    env: minimum ? { ...env,LLV_MINIMUM_SQLITE_LIBRARY:minimumSqliteLibrary(),RETIREMENT_REQUIRE_MINIMUM:"1" } : env,
    stdout:"pipe",stderr:"pipe",
  });
  const [code,out,error] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  return { code,out,error };
}
function active(filename: string) {
  const db = new Database(filename,{ readonly: true });
  try { return retirementApproval(db); } finally { db.close(); }
}

function tree(root: string): [string,string][] {
  return fs.readdirSync(root,{ recursive: true,withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.endsWith("-wal") && !entry.name.endsWith("-shm")).map(entry => {
    const full = path.join(entry.parentPath,entry.name);
    return [path.relative(root,full),crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")] as [string,string];
  }).sort(([a],[b]) => a.localeCompare(b));
}

test("production command opens read-only before the schema upgrade, reports categories and refuses stale approval", async () => {
  const { root,filename } = fixture();
  const db = new Database(filename);
  db.run("DROP INDEX registry_cold_archive");
  for (const table of ["registry_archive_members","registry_archive_decision","registry_archive_retirements","registry_archive_retirement_state","registry_archive_retirement_totals"]) db.run(`DROP TABLE ${table}`);
  db.run("DROP TRIGGER registry_archive_immutable_delete");
  db.run("CREATE TRIGGER registry_archive_immutable_delete BEFORE DELETE ON registry_archive BEGIN SELECT RAISE(ABORT,'no expiry'); END");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
  const before = tree(root);
  const dry = await run(root,["--dry-run"]);
  expect(dry.code,dry.error).toBe(0);
  expect(tree(root)).toEqual(before);
  const report = JSON.parse(dry.out);
  expect(report).toMatchObject({ category: "A",approved: false,graceMs: 3600000,batchSize: 250,cycleBatches: 4,observed: { rows: 0,bytes: 0 },retired: [] });
  expect(report.B1.rows).toBeGreaterThan(0); expect(report.B2.rows).toBeGreaterThan(0);
  expect(report.digest).toMatch(/^[a-f0-9]{64}$/);
  const refused = await run(root,["--approve","0".repeat(64)]);
  expect(refused.code).toBe(1); expect(refused.error).toContain("schema upgrade required");
  expect(tree(root)).toEqual(before);
  for (const args of [["--approve",report.digest],["--revoke"]]) {
    const result = await run(root,args);
    expect(result.code).toBe(1);
    expect(result.error).toContain("schema upgrade required");
  }
  expect(tree(root)).toEqual(before);
});

test("the seven-day boundary is strict and a repeated review at a fixed clock is stable", async () => {
  const { root,filename } = fixture();
  const cutoff = Date.parse("2026-10-08T00:00:00Z");
  const dry = async (now: number) => JSON.parse((await run(root,["--dry-run"],true,now)).out);
  for (const now of [Date.parse("2026-10-02T00:00:00Z"),cutoff]) {
    expect(await dry(now)).toMatchObject({ B1:{ rows:0 },B2:{ rows:0 } });
  }
  const now = cutoff+1000;
  const report = await dry(now);
  expect(report.B1.rows).toBeGreaterThan(0);
  expect(report.B2.rows).toBeGreaterThan(0);
  expect(await dry(now)).toEqual(report);
  expect((await run(root,["--approve",report.digest],true,now)).code).toBe(0);
  expect(active(filename)?.digest).toBe(report.digest);
  expect((await run(root,["--approve",report.digest],true,now)).code).toBe(1);
  const next = await dry(now);
  expect(next.catchUpDigest).toBe(report.catchUpDigest);
  expect((await run(root,["--approve",next.digest],true,now)).code).toBe(0);
  expect((await run(root,["--revoke"])).code).toBe(0);
  expect(active(filename)).toBeNull();
  expect((await run(root,["--approve",next.digest],true,now)).code).toBe(1);
},30_000);

test("approval binds the target file and exact catch-up set and excludes later versions across cycles", async () => {
  const { root,filename } = fixture();
  const candidate = (db: Database,id: number) => db.run(`INSERT INTO registry_archive(id,collection,row_key,value_json,row_order)
    VALUES (?,'receipts','earlier-receipt','{}',0)`,[id]);
  const db = new Database(filename);
  candidate(db,800);
  db.close();
  const report = async (directory: string) => {
    const dry = await run(directory,["--dry-run"]);
    expect(dry.code,dry.error).toBe(0);
    const { digest,catchUpDigest,ranges,...counts } = JSON.parse(dry.out);
    return { digest,catchUpDigest,ranges,counts };
  };
  const original = await report(root);
  const other = fixture();
  fs.copyFileSync(filename,other.filename);
  const identicalCopy = await report(other.root);
  expect(identicalCopy.counts).toEqual(original.counts);
  expect(identicalCopy.catchUpDigest).toBe(original.catchUpDigest);
  expect(identicalCopy.digest).not.toBe(original.digest);
  expect((await run(other.root,["--approve",original.digest])).code).toBe(1);
  expect(active(other.filename)).toBeNull();

  const writer = new Database(filename);
  try {
    writer.transaction(() => {
      writer.run("DROP TRIGGER registry_archive_immutable_delete");
      writer.run("DELETE FROM registry_archive WHERE id=800");
      writer.run(GUARDED_ARCHIVE_DELETE);
      candidate(writer,801);
    })();
  } finally { writer.close(); }
  const changed = await report(root);
  expect(changed.ranges.at(-1)).toEqual([801,801]);
  expect(changed.counts).toEqual(original.counts);
  expect(changed.catchUpDigest).not.toBe(original.catchUpDigest);
  for (const attempt of ["first approval", "retry"]) {
    const stale = await run(root,["--approve",original.digest]);
    expect(stale.code,attempt).toBe(1);
    expect(stale.error).toContain("report digest changed");
    expect(active(filename)).toBeNull();
  }
  const accepted = await run(root,["--approve",changed.digest]);
  expect(accepted.code,accepted.error).toBe(0);
  expect(active(filename)?.digest).toBe(changed.digest);

  const store = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); } });
  const later = new Database(filename);
  try {
    candidate(later,802);
    const page = store.prepareArchiveRetirement()!;
    expect(page.rows.map(row => row.id)).toContain(801);
    expect(page.rows.map(row => row.id)).not.toContain(802);
    page.rows.push({ id: 802, fingerprint: page.rows[0]!.fingerprint, bytes: 2 });
    expect(store.retireSupersededArchive(page,RETIREMENT_NOW)).toBe(0);
    expect(later.query("SELECT id FROM registry_archive_members WHERE id=802").get()).toBeNull();
    later.run("INSERT INTO registry_archive_retirements VALUES (802,'receipts',2,0)");
    expect(store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS)).toBeGreaterThan(0);
    for (const cycle of [2,3]) {
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW+cycle*RETIREMENT_GRACE_MS)).toBe(0);
    }
    expect(later.query("SELECT id FROM registry_archive WHERE id IN (801,802)").all()).toEqual([{ id: 802 }]);
  } finally { later.close(); store.close(); }
  await report(root);
  fs.renameSync(filename,path.join(root,"retired.sqlite"));
  fs.copyFileSync(other.filename,filename);
  expect(active(filename)).toBeNull();
  expect((await run(root,["--approve",changed.digest])).code).toBe(1);
});

test("approval succeeds while another process keeps writing to the registry", async () => {
  const { root,filename } = fixture();
  const dry = await run(root,["--dry-run"]);
  expect(dry.code,dry.error).toBe(0);
  const reviewed = JSON.parse(dry.out);
  const writer = new Database(filename);
  try {
    writer.run("PRAGMA busy_timeout = 5000");
    let writes = 0;
    const write = () => {
      writer.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error',?) WHERE collection='receipts' AND row_key='retention-launch-0'",["live".repeat(++writes)]);
    };
    write();
    // Held across the command's report and its first staging transaction.
    writer.run("BEGIN IMMEDIATE");
    write();
    const command = run(root,["--approve",reviewed.digest]);
    let settled = false;
    const finished = command.finally(() => { settled = true; });
    for (let wait=0;wait<100 && !settled;wait++) await Bun.sleep(20);
    expect(settled).toBe(false);
    writer.run("COMMIT");
    while (!settled) {
      writer.transaction(write).immediate();
      await Bun.sleep(5);
    }
    const accepted = await finished;
    expect(accepted.code,accepted.error).toBe(0);
    const approved = JSON.parse(accepted.out);
    expect(approved.collections).not.toEqual(reviewed.collections);
    expect(approved).toMatchObject({ approved: true,digest: reviewed.digest,catchUpDigest: reviewed.catchUpDigest });
    expect(active(filename)?.digest).toBe(reviewed.digest);
    expect(writer.query("SELECT COUNT(*) AS n FROM registry_archive_members").get())
      .toEqual({ n: reviewed.collections.reduce((sum: number,row: { eligibleRows: number }) => sum+row.eligibleRows,0) });
  } finally { writer.close(); }
},30_000);

for (const [point,stands] of [["after-marker",false],["after-commit",true]] as const) {
  test(`a dry run tells whether an approval killed ${point} is in force, and withdrawal restores no version`, async () => {
    const { root,filename } = fixture();
    const dry = async () => JSON.parse((await run(root,["--dry-run"])).out);
    const reviewed = await dry();
    expect(reviewed.activeDigest).toBeNull();
    const killed = await run(root,["--approve",reviewed.digest],true,RETIREMENT_NOW,point);
    expect(killed.code).not.toBe(0);
    expect(killed.out).toBe("");
    const checked = await dry();
    expect(checked).toMatchObject({ approved:false,activeDigest: stands ? reviewed.digest : null });
    expect(active(filename)?.digest ?? null).toBe(checked.activeDigest);
    if (!stands) {
      const accepted = await run(root,["--approve",checked.digest]);
      expect(accepted.code,accepted.error).toBe(0);
      expect(JSON.parse(accepted.out).activeDigest).toBe(checked.digest);
    }

    const store = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); } });
    const db = new Database(filename);
    try {
      const versions = () => db.query<{ n:number },[]>("SELECT COUNT(*) AS n FROM registry_archive").get()!.n;
      const before = versions();
      expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW)).toBe(0);
      const retired = store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS);
      expect(retired).toBeGreaterThan(0);
      const withdrawn = await run(root,["--revoke"]);
      expect(JSON.parse(withdrawn.out)).toEqual({ revoked:true,approved:false });
      expect((await dry()).activeDigest).toBeNull();
      expect(versions()).toBe(before-retired);
    } finally { db.close(); store.close(); }
  },30_000);
}

test("invalid arguments and missing databases fail without creating an approval", async () => {
  const { root,filename } = fixture();
  for (const args of [[],["--apply"],["--dry-run","--approve","x"],["--approve"]]) {
    const result = await run(root,args); expect(result.code).toBe(1); expect(result.error).toContain("usage:");
    expect(fs.existsSync(retirementApprovalFile(filename))).toBe(false);
  }
  const missing = path.join(root,"empty"); fs.mkdirSync(missing);
  for (const name of ["home","config","tmp"]) fs.mkdirSync(path.join(missing,name));
  const result = await run(missing,["--dry-run"]);
  expect(result.code).toBe(1); expect(fs.existsSync(path.join(missing,"agent-registry.sqlite"))).toBe(false);
});


test("a pending JSON import refuses reports and approval in explicit and default SQLite modes", async () => {
  const { root,filename } = fixture();
  fs.writeFileSync(path.join(root,"agent-registry.json"),JSON.stringify({ version: 2,entries: {},receipts: {} }));
  for (const mode of ["off","dual-write"]) {
    fs.writeFileSync(path.join(root,"agent-registry.backend.json"),JSON.stringify({ schemaVersion: 1,mode,
      sqliteFile: mode === "off" ? null : "agent-registry.sqlite",publishedAt: "2026-10-01T00:00:00Z" }));
    for (const explicit of [false,true]) {
      const before = tree(root);
      for (const args of [["--dry-run"],["--approve","0".repeat(64)]]) {
        const result = await run(root,args,explicit);
        expect(result.code).toBe(1); expect(result.error).toContain("registry import is pending");
        expect(tree(root)).toEqual(before);
        expect(fs.existsSync(retirementApprovalFile(filename))).toBe(false);
      }
    }
  }
});

test("restoring an observed generation in place cannot undo an acknowledged revoke", async () => {
  const { root,filename } = fixture();
  const db = new Database(filename);
  db.run("INSERT INTO registry_archive VALUES (801,'receipts','saved','{}',1)");
  db.close();
  const dry = JSON.parse((await run(root,["--dry-run"])).out);
  expect((await run(root,["--approve",dry.digest])).code).toBe(0);
  const open = () => new SqliteAgentRegistryStore(filename,{
    normalize:normalizeRegistry,initialSnapshot:() => { throw new Error("already imported"); },
  });
  const writer = open();
  try { writer.retireSupersededArchive(writer.prepareArchiveRetirement(),RETIREMENT_NOW); }
  finally { writer.close(); }
  const backup = new Database(filename);
  backup.run("PRAGMA wal_checkpoint(TRUNCATE)");
  backup.close();
  const image = fs.readFileSync(filename);
  const inode = fs.statSync(filename,{bigint:true}).ino;
  expect((await run(root,["--revoke"])).code).toBe(0);
  fs.writeFileSync(filename,image);
  expect(fs.statSync(filename,{bigint:true}).ino).toBe(inode);
  expect(active(filename)).toBeNull();
  const restored = open();
  try {
    expect(restored.prepareArchiveRetirement()).toBeUndefined();
    expect(restored.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS)).toBe(0);
  } finally { restored.close(); }
  const reader = new Database(filename,{readonly:true});
  try {
    expect(reader.query("SELECT observed_at FROM registry_archive_members WHERE id=801").get()).toEqual({observed_at:RETIREMENT_NOW});
    expect(reader.query("SELECT id FROM registry_archive WHERE id=801").get()).toEqual({id:801});
  } finally { reader.close(); }
},30_000);

for (const mode of ["rename","in-place","in-place after observation"] as const) {
  test(`801 with equal-size replacement content survives restore by ${mode}`, async () => {
    const { root,filename } = fixture();
    const checkpoint = path.join(root,"checkpoint.sqlite");
    const open = () => new SqliteAgentRegistryStore(filename,{
      normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); },
    });
    const origin = new Database(filename);
    origin.run(`INSERT INTO registry_archive VALUES (801,'receipts','unchanged','"one"',1)`);
    origin.run("INSERT INTO registry_archive_retirements VALUES (801,'receipts',5,0)");
    expect(() => origin.run("DELETE FROM registry_archive WHERE id=801")).toThrow("retained");
    origin.close();
    const dry = async () => JSON.parse((await run(root,["--dry-run"])).out);
    const original = await dry();
    expect((await run(root,["--approve",original.digest])).code).toBe(0);
    const first = open();
    expect(first.retireSupersededArchive(undefined,RETIREMENT_NOW)).toBe(0);
    if (mode === "in-place after observation") first.retireSupersededArchive(first.prepareArchiveRetirement(),RETIREMENT_NOW);
    first.close();
    const source = new Database(filename);
    source.run("VACUUM INTO ?",[checkpoint]);
    source.run("PRAGMA wal_checkpoint(TRUNCATE)");
    source.close();
    const replacement = new Database(checkpoint);
    replacement.run("DROP TRIGGER registry_archive_immutable_delete");
    replacement.run("DELETE FROM registry_archive WHERE id=801");
    replacement.run(`INSERT INTO registry_archive VALUES (801,'receipts','unchanged','"two"',1)`);
    replacement.run(GUARDED_ARCHIVE_DELETE);
    replacement.close();
    const identity = () => {
      const { dev,ino } = fs.statSync(filename,{ bigint:true });
      return [dev,ino];
    };
    const before = identity();
    if (mode === "rename") {
      fs.renameSync(checkpoint,filename);
      expect(identity()).not.toEqual(before);
      expect(active(filename)).toBeNull();
    } else {
      fs.writeFileSync(filename,fs.readFileSync(checkpoint));
      expect(identity()).toEqual(before);
      expect(active(filename)?.digest).toBe(original.digest);
    }
    const reader = new Database(filename,{ readonly:true });
    const value = () => reader.query("SELECT value_json FROM registry_archive WHERE id=801").get();
    const store = open();
    try {
      expect(value()).toEqual({ value_json:'"two"' });
      expect((await dry()).catchUpDigest).not.toBe(original.catchUpDigest);
      store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW);
      expect(value()).toEqual({ value_json:'"two"' });
      for (const delta of [-1,0]) {
        store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+delta);
        expect(value()).toEqual({ value_json:'"two"' });
      }
      store.retireSupersededArchive(undefined,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
      expect(value()).toEqual({ value_json:'"two"' });
      const fresh = await dry();
      expect((await run(root,["--approve",fresh.digest])).code).toBe(0);
      store.retireSupersededArchive(store.prepareArchiveRetirement(),RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
      store.retireSupersededArchive(undefined,RETIREMENT_NOW+2*RETIREMENT_GRACE_MS);
      expect(value()).toEqual({ value_json:'"two"' });
      store.retireSupersededArchive(undefined,RETIREMENT_NOW+2*RETIREMENT_GRACE_MS+1);
      expect(value()).toBeNull();
    } finally { store.close(); reader.close(); }
  },30_000);
}

/** Synthetic A/B: one archive version 801 with the same ID, key, order and
 * length and different content. Everything the old approval could touch is
 * read by a fresh reader after every step and compared with B as it stood
 * immediately after the replacement, at one fixed report time. */
function restoreCounters(filename: string) {
  const db = new Database(filename,{ readonly:true });
  try {
    const all = (sql: string) => db.query(sql).all();
    const report = archiveRetirementReport(db,databaseFileIdentity(filename),RETIREMENT_NOW);
    const keys = ["logicalRows","coldRows","hotBytes","compatibilityBytes","liveArchiveBytes","supersededRows",
      "supersededBytes","eligibleRows","eligibleBytes","highWaterRows"] as const;
    return {
      archive: all("SELECT * FROM registry_archive ORDER BY id"),
      collections: report.collections,
      totals: Object.fromEntries(keys.map(key => [key,report.collections.reduce((sum,row) => sum+Number(row[key]),0)])),
      retired: report.retired, ranges: report.ranges, catchUpDigest: report.catchUpDigest, B1: report.B1, B2: report.B2,
      changes: all("SELECT * FROM registry_changes ORDER BY seq"),
      ledger: all("SELECT * FROM registry_archive_retirements ORDER BY id"),
      members: all("SELECT generation,id,fingerprint,bytes,observed_at FROM registry_archive_members ORDER BY generation,id") as
        { generation: string; id: number; fingerprint: string; bytes: number; observed_at: number | null }[],
    };
  } finally { db.close(); }
}

test("4154 restore-counters", async () => {
  const matrix: string[] = [];
  for (const mode of ["rename","in-place"] as const) {
    for (const timing of ["before observation","after observation"] as const) {
      const { root,filename } = fixture();
      const checkpoint = path.join(root,"checkpoint.sqlite");
      const open = () => new SqliteAgentRegistryStore(filename,{
        normalize: normalizeRegistry,initialSnapshot: () => { throw new Error("already imported"); },
      });
      const origin = new Database(filename);
      // Only the synthetic version is eligible: the old approval lists 801 alone.
      origin.run("DROP TRIGGER registry_archive_immutable_delete");
      origin.run(`DELETE FROM registry_archive AS a WHERE ${SUPERSEDED_ARCHIVE}`);
      origin.run(GUARDED_ARCHIVE_DELETE);
      origin.run(`INSERT INTO registry_archive VALUES (801,'receipts','unchanged','"one"',1)`);
      // A legacy ID-only ledger timestamp must not authorize anything.
      origin.run("INSERT INTO registry_archive_retirements VALUES (801,'receipts',5,0)");
      origin.close();
      const original = JSON.parse((await run(root,["--dry-run"])).out);
      expect(original.ranges).toEqual([[801,801]]);
      expect((await run(root,["--approve",original.digest])).code).toBe(0);
      const generation = active(filename)!.generation;
      // The writer opens once before the image in every case, so B already
      // carries whatever an open writes; only the observation differs.
      const observer = open();
      try {
        expect(observer.retireSupersededArchive(timing === "after observation" ? observer.prepareArchiveRetirement() : undefined,RETIREMENT_NOW)).toBe(0);
      } finally { observer.close(); }
      const source = new Database(filename);
      source.run("VACUUM INTO ?",[checkpoint]);
      source.run("PRAGMA wal_checkpoint(TRUNCATE)");
      source.close();
      const replacement = new Database(checkpoint);
      replacement.run("DROP TRIGGER registry_archive_immutable_delete");
      replacement.run("DELETE FROM registry_archive WHERE id=801");
      replacement.run(`INSERT INTO registry_archive VALUES (801,'receipts','unchanged','"two"',1)`);
      replacement.run(GUARDED_ARCHIVE_DELETE);
      replacement.close();
      const identity = () => { const { dev,ino } = fs.statSync(filename,{ bigint:true }); return [dev,ino]; };
      const before = identity();
      if (mode === "rename") {
        fs.renameSync(checkpoint,filename);
        expect(identity()).not.toEqual(before);
        expect(active(filename)).toBeNull();
      } else {
        fs.writeFileSync(filename,fs.readFileSync(checkpoint));
        expect(identity()).toEqual(before);
        expect(active(filename)?.digest).toBe(original.digest);
      }
      // Reference B, read immediately after the replacement.
      const b = restoreCounters(filename);
      const row801 = b.archive.filter(row => (row as { id: number }).id === 801);
      expect(row801).toHaveLength(1);
      expect(Object.values(row801[0] as object)).toContain('"two"');
      expect('"two"'.length).toBe('"one"'.length);
      expect(b.ranges).toEqual([[801,801]]);
      expect(b.totals.eligibleRows).toBe(1);
      expect(b.members.filter(row => row.generation === generation).map(row => [row.id,row.observed_at]))
        .toEqual([[801,timing === "after observation" ? RETIREMENT_NOW : null]]);
      const without801 = b.members.filter(row => !(row.generation === generation && row.id === 801));
      // Rename disables the old approval. In place it stays active: the content
      // mismatch discards 801 when it is observed or when it falls due.
      const keeps801 = (step: string) => mode === "rename"
        || (timing === "after observation" && (step === "first pass" || step === "grace-1"));
      const check = (step: string) => {
        const state = restoreCounters(filename);
        expect(state).toEqual({ ...b,members: keeps801(step) ? b.members : without801 });
        matrix.push(`${mode} | ${timing} | ${step} | deletions=0 | B unchanged | member801=${keeps801(step) ? "kept" : "discarded"}`);
      };
      const store = open();
      try {
        const steps: [string,number][] = [["first pass",RETIREMENT_NOW],["grace-1",RETIREMENT_NOW+RETIREMENT_GRACE_MS-1],
          ["grace",RETIREMENT_NOW+RETIREMENT_GRACE_MS],["grace+1",RETIREMENT_NOW+RETIREMENT_GRACE_MS+1]];
        for (const [step,now] of steps) {
          expect(store.retireSupersededArchive(store.prepareArchiveRetirement(),now)).toBe(0);
          check(step);
        }
      } finally { store.close(); }
      const reopened = open();
      try {
        expect(reopened.retireSupersededArchive(reopened.prepareArchiveRetirement(),RETIREMENT_NOW+RETIREMENT_GRACE_MS+1)).toBe(0);
        expect(reopened.retireSupersededArchive(undefined,RETIREMENT_NOW+2*RETIREMENT_GRACE_MS+1)).toBe(0);
      } finally { reopened.close(); }
      check("reopen");
    }
  }
  console.log(`4154 restore-counters matrix ${matrix.length} checks\n${matrix.join("\n")}`);
  expect(matrix).toHaveLength(20);
},180_000);
