import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, normalizeRegistry } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { archiveRetirementReport, retirementDiagnostics, retirementSampleSequence, RETIREMENT_GRACE_MS } from "@/lib/agent/registryArchiveRetirement";
import { approveFixture, preservation, RETIREMENT_NOW, retirementFixture } from "@/lib/agent/registryArchiveRetirement.fixture";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";

// Synthetic, public fixture with the measured production distribution. Never
// accepts a source database or a state directory. Every file is owned here.
// Logical, cold, superseded by a cold version, promoted hot, deleted, payload bytes.
// The three history counts follow the per-collection table in the retention design.
const shape = [
  ["heldDeliveries",34653,34273,175,1,3691,1240],
  ["deliveryOperationOwners",40330,39889,183,65,0,11290],
  ["receipts",23564,23173,6664,5,0,8430],
  ["conversations",22842,10855,126130,182290,0,1660],
  ["entries",21267,20929,2002,8,0,1430],
  ["lineageEdges",19103,17677,19,5,0,925],
  ["memberships",17510,16115,0,0,0,325],
  ["migrationIntents",281,207,1,1,0,500],
  ["agentStates",18348,0,0,0,0,1315],
] as const;
if (process.argv.slice(2).join(" ") !== "--fixture") throw new Error("usage: measure-registry-archive-retirement.ts --fixture");
const root = fs.mkdtempSync(path.join(os.tmpdir(),"registry-retirement-measure-"));
try {
  const templatesRoot = path.join(root,"templates"); fs.mkdirSync(templatesRoot);
  const templatesFile = retirementFixture(templatesRoot,8);
  const templates = new Database(templatesFile,{ readonly: true });
  const filename = path.join(root,"agent-registry.sqlite");
  const store = new SqliteAgentRegistryStore(filename,{ normalize: normalizeRegistry,initialSnapshot: normalizeRegistry({ version: 2,entries: {},receipts: {} }) });
  const db = new Database(filename); db.run("PRAGMA foreign_keys=ON");
  db.run("PRAGMA auto_vacuum=NONE"); db.run("VACUUM");
  try {
    const row = db.query("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES (?,?,?,?)");
    const archive = db.query<{ id: number }, [string,string,string,number]>("INSERT INTO registry_archive(collection,row_key,value_json,row_order) VALUES (?,?,?,?) RETURNING id");
    const mapping = db.query("INSERT INTO registry_cold VALUES (?,?,?)");
    db.transaction(() => {
      for (const [collection,logical,cold,replaced,promoted,deleted,payloadBytes] of shape) {
        const raw = templates.query<{ value_json: string }, [string]>("SELECT value_json FROM registry_rows WHERE collection=? ORDER BY row_order DESC LIMIT 1").get(collection)?.value_json ?? "{}";
        const original = JSON.parse(raw);
        const retained = templates.query<{ row_key: string; value_json: string }, [string]>("SELECT row_key,value_json FROM registry_rows WHERE collection=? ORDER BY row_order").all(collection);
        const keyAt = (n: number) => retained[n]?.row_key ?? `fixture-${collection}-${String(n).padStart(6,"0")}`;
        const hot = logical-cold;
        const padding = "y".repeat(Math.max(0,payloadBytes-Buffer.byteLength(raw)-100));
        // Seed older IDs first. Leave the last row as the order fence.
        for (let n=0;n<replaced+promoted+deleted;n++) {
          const order = n<replaced ? hot+n%(cold-1) : (n-replaced)%hot;
          const key = n<replaced+promoted ? keyAt(order) : `deleted-${n}`;
          archive.get(collection,key,JSON.stringify({ ...original,id: key,fixtureVersion: n,fixturePadding: padding }),order);
        }
        for (let n=0;n<logical;n++) {
          const key = keyAt(n);
          const value = n<retained.length ? JSON.parse(retained[n]!.value_json)
            : { ...original,id: key,fixturePadding: "x".repeat(Math.max(0,payloadBytes-Buffer.byteLength(raw)-100)) };
          const json = JSON.stringify(value); row.run(collection,key,json,n);
          if (n>=logical-cold) mapping.run(collection,key,archive.get(collection,key,json,n)!.id);
        }
        const split = db.query<{ replaced: number; promoted: number; deleted: number }, [string]>(`
          SELECT count(c.archive_id) AS replaced, count(r.row_key)-count(c.archive_id) AS promoted,
            count(*)-count(r.row_key) AS deleted
          FROM registry_archive a LEFT JOIN registry_rows r USING(collection,row_key)
          LEFT JOIN registry_cold c USING(collection,row_key)
          WHERE a.collection=? AND NOT EXISTS (SELECT 1 FROM registry_cold k WHERE k.archive_id=a.id)`).get(collection)!;
        if (split.replaced!==replaced || split.promoted!==promoted || split.deleted!==deleted) {
          throw new Error(`unexpected superseded history for ${collection}`);
        }
      }
    })();
    console.error("fixture seeded");
    const identity = databaseFileIdentity(filename);
    const before = archiveRetirementReport(db,identity,RETIREMENT_NOW), preserved = preservation(db);
    const io = () => {
      if (process.platform !== "linux") return null;
      return Number(/^write_bytes: (\d+)$/m.exec(fs.readFileSync("/proc/self/io","utf8"))![1]);
    };
    const backup = (name: string) => {
      const target = path.join(root,name); const start = io();
      db.run("VACUUM INTO ?",[target]);
      const copy = new Database(target);
      try {
        copy.run("PRAGMA journal_mode=DELETE");
        const evidence = preservation(copy);
        if (JSON.stringify(evidence.integrity) !== '[{"integrity_check":"ok"}]' || evidence.foreignKeys.length
          || JSON.stringify(evidence)!==JSON.stringify(preserved)) throw new Error("backup preservation failed");
      } finally { copy.close(); }
      const end = io();
      return { fileBytes: fs.statSync(target).size,processWriteBytes: start===null || end===null ? null : end-start };
    };
    const backupBefore = [backup("before-1.sqlite"),backup("before-2.sqlite")];
    const writeStart = io();
    const approval = approveFixture(filename);
    if (approval.digest!==before.digest) throw new Error("approved report differs from the measured list");
    let now = RETIREMENT_NOW;
    const registry = new AgentRegistry(path.join(root,"agent-registry.json"),undefined,undefined,{ sqliteMode:"sqlite",sqliteFilename:filename,now:() => now });
    const samples = [];
    try {
      for (const phase of ["observe","retire"]) {
        now = RETIREMENT_NOW + (phase==="observe" ? 0 : RETIREMENT_GRACE_MS+1);
        for (let cycle=0;cycle<10000;cycle++) {
          const prior = retirementSampleSequence();
          await registry.retireSupersededArchive();
          const diagnostic = retirementDiagnostics(prior);
          if (diagnostic.dropped || !diagnostic.records.length) throw new Error("missing transaction sample");
          samples.push(...diagnostic.records);
          const page = store.prepareArchiveRetirement();
          if (!page || (phase==="observe" && !page.rows.length)) break;
          if (cycle===9999) throw new Error("retirement did not converge");
        }
      }
    } finally { registry.close(); }
    const writeEnd = io();
    const timings = samples.map(row => row.transactionMs);
    if (JSON.stringify(preservation(db))!==JSON.stringify(preserved)) throw new Error("preservation mismatch");
    const after = archiveRetirementReport(db,identity,RETIREMENT_NOW+RETIREMENT_GRACE_MS+1);
    if (after.collections.some(row => row.supersededRows || row.supersededBytes)) throw new Error("superseded history remains");
    const expected = before.collections.reduce((n,r) => n+r.eligibleRows,0);
    const expectedBytes = before.collections.reduce((n,r) => n+r.eligibleBytes,0);
    const total = db.query("SELECT SUM(retired) AS rows,SUM(bytes) AS bytes FROM registry_archive_retirement_totals").get();
    if (JSON.stringify(total)!==JSON.stringify({rows:expected,bytes:expectedBytes})
      || samples.reduce((sum,row) => sum+row.retired,0)!==expected) throw new Error("retired totals mismatch");
    for (const row of before.collections) {
      const actual = after.retired.find(item => item.collection===row.collection);
      if ((actual?.retired ?? 0)!==row.eligibleRows || (actual?.bytes ?? 0)!==row.eligibleBytes) throw new Error(`totals mismatch for ${row.collection}`);
    }
    const backupAfter = [backup("after-1.sqlite"),backup("after-2.sqlite")];
    timings.sort((a,b) => a-b);
    console.log(JSON.stringify({ fixture: "Synthetic production distribution; no production input",before,after,
      backupBefore,backupAfter,preservation: preserved,samples,
      maintenanceWriteBytes: writeStart===null || writeEnd===null ? null : writeEnd-writeStart,
      batchMs: { count: timings.length,p50: timings[Math.ceil(timings.length*.5)-1],p99: timings[Math.ceil(timings.length*.99)-1],max: timings.at(-1) } },null,2));
  } finally { db.close(); store.close(); templates.close(); }
} finally { fs.rmSync(root,{ recursive: true,force: true }); }
