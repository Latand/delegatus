import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityStore, conversationDigest, type TurnOwner } from "./store";
import { commitUsage, DAY, HOUR, maintainUsage } from "./tokenStore";
import { usageRecord, USAGE_NOW } from "./tokenUsage.fixture";
import { refreshTaskLimitSpend, readTaskLimitSpend, retainExpiredContributions, TASK_SPEND_DUE_SQL, type SpendDependencies, type SpendRow } from "./taskLimitSpend";
import { LIMIT_RATE_SCHEMA } from "./limitRates";
import type { BoardTask } from "@/lib/tasks/types";

let root: string, store: ActivityStore;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "task-spend-")); store = ActivityStore.open(path.join(root, "records.sqlite")); });
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
const owner: TurnOwner = { conversation: "work", project: "fixture", engine: "claude", role: "builder", pipelineId: null, stageId: null };
function commit(id: string, overrides: Partial<TurnOwner> = {}) {
  store.transaction(() => commitUsage(store.db, { owner: { ...owner, ...overrides }, records: [usageRecord(id)],
    attribution: () => ({ account: "claude:a", member: "unknown", model: null, tier: null }), malformed: 0, now: USAGE_NOW }));
}
test("token commits dirty exactly their owner, exclude the seat, and ignore replayed records", () => {
  commit("lane", { pipelineId: "lane" }); commit("chat"); commit("seat", { role: "orchestrator" });
  const dirty = () => store.db.query("SELECT key, at FROM limit_spend_dirty ORDER BY key").all();
  expect(dirty()).toEqual([{ key: `c:${conversationDigest("work")}`, at: USAGE_NOW }, { key: "p:lane", at: USAGE_NOW }]);
  store.db.exec("DELETE FROM limit_spend_dirty"); commit("lane", { pipelineId: "lane" }); expect(dirty()).toEqual([]);
});

const task = (id: string, conversations: string[] = []): BoardTask => ({ id, project: "fixture", placement: "unplaced", text: "Fixture", status: "assigned",
  createdAt: new Date(USAGE_NOW - 2 * 86400000).toISOString(), updatedAt: new Date(USAGE_NOW).toISOString(),
  assignments: conversations.map(conversationId => ({ conversationId, path: null, panePid: null, state: "delivered", error: null, at: new Date(USAGE_NOW).toISOString() })) });
function world(tasks: BoardTask[], lanes: Record<string, string[]> = {}): SpendDependencies {
  return { now: () => USAGE_NOW, tasks: ids => tasks.filter(t => ids.has(t.id)),
    source: () => ({ revision: () => 1, get: id => tasks.find(t => t.id === id) ?? null,
      keyRange: (after, _through, limit) => tasks.filter(t => `t:${t.id}` > after).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit),
      changesAfter: () => ({ revision: 1, changeFloor: 0, entries: [] }), parse: json => JSON.parse(json) }),
    pipelineTasks: id => lanes[id] ?? [],
    pipelineSource: () => ({ revision: () => 1, parse: json => JSON.parse(json),
      changesAfter: () => ({ revision: 1, changeFloor: 0, entries: [] }) }),
    observations: () => new Map(), labels: () => new Map(), history: () => ({ series: {} }) };
}
test("refresh seeds lane and standalone ownership without counting a linked lane twice or including the seat", async () => {
  const deps = world([task("a", ["work", "chat", "seat", "foreign"])], { lane: ["a"] });
  commit("lane", { pipelineId: "lane" }); commit("standalone", { conversation: "chat" }); commit("seat", { conversation: "seat", role: "orchestrator" });
  commit("foreign", { conversation: "foreign", pipelineId: "other" });
  for (let i = 0; i < 4; i++) await refreshTaskLimitSpend(store, deps);
  const result = readTaskLimitSpend(store.db, ["a"], { canChoose: true }, deps);
  expect(result.tasks.a!.providers).toHaveLength(1);
  expect(result.tasks.a!.providers[0]).toMatchObject({ engine: "claude", tokens: 240, bound: "tokens" });
  const writes = store.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
  await refreshTaskLimitSpend(store, deps);
  expect(store.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n).toBe(writes);
});

test("model costs survive refresh and reopening, across accounts, tiers and unpriced tokens", async () => {
  const deps = world([task("models", ["work"])]);
  const now = Date.parse("2026-12-20T12:00:00Z");
  deps.now = () => now;
  const put = store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?, 'codex',NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)");
  for (const [model, tier, account] of [
    ["gpt-6.3-astra", "default", "codex:a"], ["gpt-6.3-astra", "fast", "codex:b"],
    ["gpt-6.3-astra", "flex", "codex:b"], ["gpt-6.2-sol", "standard", "codex:b"],
    ["preview", "standard", "codex:a"], ["invalid/id", "standard", "codex:b"],
  ] as const) put.run(Math.floor(now / HOUR) - 1, conversationDigest("work"), model, tier, account);
  for (let i = 0; i < 4; i++) await refreshTaskLimitSpend(store, deps);
  store.close();
  store = ActivityStore.open(path.join(root, "records.sqlite"));
  for (const canChoose of [true, false]) {
    const p = readTaskLimitSpend(store.db, ["models"], { canChoose }, deps).tasks.models!.providers[0]!;
    expect(p).toMatchObject({ tokens: 6e6, apiUsd: 26, apiPricedTokens: 3e6, unpricedTokens: 3e6 });
    expect(p.models).toEqual([
      { model: "gpt-6.3-astra", tokens: 3e6, apiUsd: 24, apiPricedTokens: 2e6 },
      { model: "gpt-6.2-sol", tokens: 1e6, apiUsd: 2, apiPricedTokens: 1e6 },
      { model: "preview", tokens: 1e6, apiUsd: null, apiPricedTokens: 0 },
    ]);
    if (!canChoose) expect(p.accounts).toBeNull();
  }
});

test("model totals cross page boundaries and retain expired contributions once", async () => {
  const { computeTaskRows } = await import("./taskLimitSpend");
  const now = Date.parse("2026-12-20T12:00:00Z");
  const h = { hour: 10, conversation: "work", model: "gpt-6.3-astra", tier: "default", account: "codex:a",
    engine: "codex", pipeline: null, role: "builder", requests: 1, input: 1e6, cache_read: 0, cache_write: 0, cache_write_1h: 0, output: 0, reasoning: 0 };
  const page = (hour: number, previous: SpendRow[] = []) =>
    computeTaskRows(task("models"), [{ ...h, hour }], [], new Map(), null, now, previous);
  const old = page(10);
  const both = page(20, JSON.parse(JSON.stringify(old)));
  for (const rows of [both, retainExpiredContributions(page(20), old, 15), retainExpiredContributions(page(20), both, 15)]) {
    expect(JSON.parse(rows[0]!.model_totals!)).toEqual([{ model: h.model, tokens: 2e6, apiUsd: 16, apiPricedTokens: 2e6 }]);
  }
  expect(retainExpiredContributions(page(20), both, 15, true)[0]!.model_totals).toBe(page(20)[0]!.model_totals);
});

test("owner queries use their indexes for singleton and multiple owners without scanning hour history", async () => {
  const { ownerHoursSql } = await import("./taskLimitSpend");
  for (const owner of ["p:lane", `c:${conversationDigest("work")}`]) {
    const query = ownerHoursSql(owner,null,1000);
    const plan = JSON.stringify(store.db.query(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.binds));
    expect(plan).toContain(owner.startsWith("p:") ? "usage_hours_pipeline" : "usage_hours_conversation");
    expect(plan).not.toContain("SCAN usage_hours");
  }
});

test("rated, partial, unpriced and unattributed rows retain their bound and window evidence", async () => {
  const { computeTaskRows } = await import("./taskLimitSpend");
  const { HOUR, DAY } = await import("./tokenStore");
  const now = USAGE_NOW, hour = Math.floor(now/HOUR)-1;
  const observations = new Map([["claude:a", { session: { usedPercent: 60,resetsAt: now/1000+3600 },
    weekly: { usedPercent: 40,resetsAt: now/1000+DAY/1000 },plan: "max",capturedAt: now/1000 }]]);
  const day = new Date(hour*HOUR).toISOString().slice(0,10);
  const rates = (["weekly","session"] as const).map(window => ({ account: "claude:a",window,day,rate: window === "weekly" ? 2 : 5,
    rise: 10,weight: 5,source: "own" as const,plan: "max",frozen: 0,computed_at: now }));
  const h = { hour,conversation: "d",model: "claude-sonnet-5",tier: "standard",account: "claude:a",engine: "claude",pipeline: null,role: "builder",
    requests: 1,input: 1000000,cache_read: 0,cache_write: 0,cache_write_1h: 0,output: 0,reasoning: 0 };
  const rows = computeTaskRows(task("a"),[h,{ ...h,model: "unpriced" },{ ...h,account: "unknown" }],rates,observations,now-3*DAY,now,[],"2026-11-26");
  const a = rows.find(r=>r.account==="claude:a")!;
  expect(a).toMatchObject({ tokens: 2000000,weekly_pp: 4,window_pp: 4,session_pp: 10,unpriced_tokens: 1000000,floor: null });
  const put = store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const r of rows) put.run(r.task,r.account,r.engine,r.tokens,r.unpriced_tokens,r.weight,r.rated_weight,r.weekly_pp,r.window_start,r.window_pp,r.session_start,r.session_pp,r.first_hour,r.last_hour,r.floor,now);
  const deps = { ...world([task("a")]),observations: () => observations };
  expect(readTaskLimitSpend(store.db,["a"],{ canChoose: true },deps).tasks.a!.providers[0]).toMatchObject({ bound: "approx",floor: null,weeklyPp: 4 });
  expect(readTaskLimitSpend(store.db,["a"],{ canChoose: false },deps).tasks.a!.providers[0]!.accounts).toBeNull();
  expect(computeTaskRows(task("a"),[h],rates,observations,now,now)[0]!.floor).toBe("before-counting");
});

test("a calibration from an expired meter version cannot price current task shares", async () => {
  const { computeTaskRows } = await import("./taskLimitSpend");
  const now=USAGE_NOW, hour=Math.floor(now/HOUR), day=new Date(hour*HOUR).toISOString().slice(0,10);
  const h={hour,conversation:"fixture",model:"claude-sonnet-5",tier:"standard",account:"claude:a",engine:"claude",pipeline:null,role:"builder",
    requests:1,input:1_000_000,cache_read:0,cache_write:0,cache_write_1h:0,output:0,reasoning:0};
  const stale={account:"claude:a",window:"weekly" as const,day,rate:2,weight:2.5,rise:10,source:"own" as const,plan:"max",frozen:0,computed_at:now,meter_version:"expired-pricing-version"};
  const [row]=computeTaskRows(task("stale"),[h],[stale],new Map(),now-3*DAY,now);
  expect(row).toMatchObject({tokens:1_000_000,weekly_pp:null,rated_weight:0,weight:2});
});

test("pipeline binding changes remap old and new tasks without another token write", async () => {
  const tasks = [task("a"),task("b")], lanes = { lane: ["a"] };
  const deps = world(tasks,lanes);
  commit("lane", { pipelineId: "lane" });
  for (let i=0;i<4;i++) await refreshTaskLimitSpend(store,deps);
  expect(readTaskLimitSpend(store.db,["a","b"],{canChoose:true},deps).tasks.a!.providers).toHaveLength(1);
  lanes.lane = ["b"];
  let revision=1;
  deps.pipelineSource=()=>({revision:()=>revision,parse:json=>JSON.parse(json),
    changesAfter:(from:number)=>({revision,changeFloor:0,entries:from<revision?[{revision,key:"lane",operation:"upsert" as const,valueJson:"{}",rowRevision:revision}]:[]})});
  // Install the initial cursor, then change only pipeline membership.
  await refreshTaskLimitSpend(store,deps);
  revision=2;
  await refreshTaskLimitSpend(store,deps);
  const response = readTaskLimitSpend(store.db,["a","b"],{canChoose:true},deps);
  expect(response.tasks.a!.providers).toEqual([]); expect(response.tasks.b!.providers[0]!.tokens).toBe(120);
});

test("deleting a task removes its spend and owner mappings", async () => {
  const tasks=[task("b")],deps=world(tasks,{lane:["b"]});
  commit("lane",{pipelineId:"lane"});
  for(let i=0;i<4;i++) await refreshTaskLimitSpend(store,deps);
  tasks.pop(); store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?)").run("t:b",USAGE_NOW+1);
  await refreshTaskLimitSpend(store,deps);
  expect(store.db.query("SELECT * FROM task_limit_spend WHERE task='b'").all()).toEqual([]);
  expect(store.db.query("SELECT * FROM task_spend_owners WHERE task='b'").all()).toEqual([]);
});

test("seed pages resume after reopening the store and never exceed 200 tasks or 100 recomputations", async () => {
  const tasks = Array.from({length:405},(_,i)=>task(String(i).padStart(3,"0")));
  const deps = world(tasks);
  const first = await refreshTaskLimitSpend(store,deps);
  expect(first.tasks).toBeLessThanOrEqual(100);
  expect(store.db.query<{seed:string},[]>("SELECT seed FROM limit_spend_meta").get()!.seed).toBe("tasks:t:199");
  store.close(); store = ActivityStore.open(path.join(root,"records.sqlite"));
  await refreshTaskLimitSpend(store,deps);
  expect(store.db.query<{seed:string},[]>("SELECT seed FROM limit_spend_meta").get()!.seed).toBe("tasks:t:399");
  for (let i=0;i<6;i++) await refreshTaskLimitSpend(store,deps);
  expect(store.db.query("SELECT * FROM limit_spend_dirty").all()).toEqual([]);
  const src = deps.source()!;
  deps.source = () => ({...src,revision:()=>10,changesAfter:()=>({revision:10,changeFloor:5,entries:[]})});
  await refreshTaskLimitSpend(store,deps);
  expect(store.db.query<{seed:string},[]>("SELECT seed FROM limit_spend_meta").get()!.seed).toBe("tasks:");
});

test("task feed edits replace conversation assignments and a log deletion removes the projection", async () => {
  const tasks = [task("a",["work"])], deps = world(tasks);
  commit("first"); for(let i=0;i<4;i++) await refreshTaskLimitSpend(store,deps);
  const src=deps.source()!;
  tasks[0]=task("a",["replacement"]);
  deps.source=()=>({...src,revision:()=>2,changesAfter:()=>({revision:2,changeFloor:0,entries:[{revision:2,key:"t:a",operation:"upsert",valueJson:JSON.stringify(tasks[0]),rowRevision:2}]})});
  await refreshTaskLimitSpend(store,deps);
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers).toEqual([]);
  deps.source=()=>({...src,revision:()=>3,changesAfter:()=>({revision:3,changeFloor:0,entries:[{revision:3,key:"t:a",operation:"delete",valueJson:null,rowRevision:null}]})});
  await refreshTaskLimitSpend(store,deps);
  expect(store.db.query("SELECT * FROM task_spend_owners").all()).toEqual([]);
});


test("the 50k row budget resumes a large task in a new process without publishing a partial total", async () => {
  const now=USAGE_NOW, hour=Math.floor(now/3600000)-1;
  store.transaction(()=>{
    store.db.query(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50001)
      INSERT INTO usage_hours SELECT '',?, 'conversation', 'model-'||i,'standard','claude:a','claude',NULL,'builder','operator','lane',NULL,1,1,0,0,0,0,0 FROM n`).run(hour);
  });
  const tasks=[task("a")],deps=world(tasks,{lane:["a"]});
  // Seed task owners, then the pipeline page makes this task eligible.
  await refreshTaskLimitSpend(store,deps);
  const first=await refreshTaskLimitSpend(store,deps);
  expect(first.rows).toBe(50000); expect(first.tasks).toBe(0);
  expect(store.db.query("SELECT * FROM task_limit_spend").all()).toEqual([]);
  expect(store.db.query("SELECT * FROM task_spend_progress").all()).toHaveLength(1);
  store.close();
  const script=`import { ActivityStore } from ${JSON.stringify(new URL("./store.ts",import.meta.url).href)};
    import { refreshTaskLimitSpend } from ${JSON.stringify(new URL("./taskLimitSpend.ts",import.meta.url).href)};
    const tasks=${JSON.stringify(tasks)}, store=ActivityStore.open(process.argv[1]);
    const result=await refreshTaskLimitSpend(store,{now:()=>${now},source:()=>null,tasks:ids=>tasks.filter(t=>ids.has(t.id)),pipelineTasks:()=>['a'],observations:()=>new Map(),labels:()=>new Map(),history:()=>({series:{}})});
    console.log(JSON.stringify(result));store.close();`;
  const child=Bun.spawn([process.execPath,"-e",script,path.join(root,"records.sqlite")],{stdout:"pipe",stderr:"pipe"});
  const [out,err]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text()]);
  expect(await child.exited,err).toBe(0); expect(JSON.parse(out).rows).toBe(1);
  store=ActivityStore.open(path.join(root,"records.sqlite"));
  expect(store.db.query<{tokens:number},[]>("SELECT tokens FROM task_limit_spend").get()!.tokens).toBe(50001);
  expect(store.db.query("SELECT * FROM task_spend_progress").all()).toEqual([]);
});

test("a held SQLite writer defers asynchronously and the pass recovers after release",async()=>{
  const { Database }=await import("bun:sqlite");
  const { stateLockWaitsInFlight }=await import("@/lib/state/lockWait");
  const peer=new Database(path.join(root,"records.sqlite"));peer.exec("BEGIN IMMEDIATE");
  const refresh=refreshTaskLimitSpend(store,world([task("a")]));
  try {
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(stateLockWaitsInFlight().some(w=>w.callSite==="activity.transaction")).toBe(true);
  } finally {peer.exec("ROLLBACK");peer.close();}
  await refresh;
  expect(store.db.query<{seed:string},[]>("SELECT seed FROM limit_spend_meta").get()!.seed).toBe("lanes:");
});


test("read-time weekly and session starts accept five minutes of jitter and refuse reset or overlapping evidence", () => {
  const now=USAGE_NOW, start=now/1000-10000, session=now/1000-2000;
  const put=store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  put.run("a","claude:a","claude",1000,0,10,10,7,start+299,3,session+299,5,1,Math.floor(now/3600000)-1,null,now);
  let weekly=start, short=session;
  const deps:SpendDependencies={...world([task("a")]),observations:()=>new Map([["claude:a",{session:{usedPercent:20,resetsAt:short+18000},weekly:{usedPercent:40,resetsAt:weekly+604800},plan:"max",capturedAt:now/1000}]])};
  const account=()=>readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers[0]!.accounts![0]!;
  expect(account().week).toEqual({usedPercent:40,taskPp:3});expect(account().sessionPp).toBe(5);
  weekly+=1000;short+=1000;
  expect(account().week!.taskPp).toBeNull();expect(account().sessionPp).toBeNull();
  weekly=now/1000-1000;store.db.query("UPDATE task_limit_spend SET last_hour=?").run(Math.floor(now/3600000)-2);
  expect(account().week!.taskPp).toBe(0);
  short=now/1000-18000;expect(account().sessionPp).toBeNull();
  deps.observations=()=>new Map([["claude:a",{session:null,weekly:{usedPercent:40,resetsAt:null},plan:"max",capturedAt:now/1000}]]);
  expect(account().week).toEqual({usedPercent:40,taskPp:null});
});

test("weekly task spend stays unknown without a usable rate and is zero only before the window", () => {
  const start=USAGE_NOW/1000-3*86400;
  store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("a","claude:a","claude",1_000_000,1_000_000,0,0,null,null,null,null,null,Math.floor(USAGE_NOW/3600000)-1,Math.floor(USAGE_NOW/3600000)-1,null,USAGE_NOW);
  const deps={...world([task("a")]),observations:()=>new Map([["claude:a",{session:null,weekly:{usedPercent:50,resetsAt:USAGE_NOW/1000+4*86400},plan:"max",capturedAt:USAGE_NOW/1000}]])};
  const account=()=>readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers[0]!.accounts![0]!;
  expect(account().week!.taskPp).toBeNull();
  store.db.query("UPDATE task_limit_spend SET last_hour=?").run(Math.floor(start*1000/3600000)-1);
  expect(account().week!.taskPp).toBe(0);
});

test("incomplete token coverage keeps the counted task estimate approximate as the tail arrives", async () => {
  const tasks=[task("a",["work"])],deps=world(tasks),hour=Math.floor(USAGE_NOW/HOUR)-1,day=new Date(hour*HOUR).toISOString().slice(0,10);
  const ownerKey=`c:${conversationDigest("work")}`;
  store.transaction(()=>{
    store.db.query("UPDATE usage_meta SET counted_from=?,complete=0,pending_bytes=10000").run(USAGE_NOW-4*DAY);
    store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
      .run(hour,conversationDigest("work"),"claude-sonnet-5","standard","claude:a","claude");
    store.db.query("INSERT INTO task_spend_owners VALUES(?,?)").run(ownerKey,"a");
    store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?)").run("t:a",USAGE_NOW);
    store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run("claude:a","weekly",day,2,20,10,"own","max",1,USAGE_NOW);
    store.db.query(`UPDATE limit_spend_meta SET seed='done',task_revision=1,task_key='',pipeline_revision=1,pipeline_key='',pipeline_seed='done',
      aggregate_schema=2,rate_schema=${LIMIT_RATE_SCHEMA},rates_hour=?`).run(Math.floor(USAGE_NOW/HOUR));
  });
  deps.observations=()=>new Map([["claude:a",{session:null,weekly:{usedPercent:30,resetsAt:USAGE_NOW/1000+7*86400},plan:"max",capturedAt:USAGE_NOW/1000}]]);
  await refreshTaskLimitSpend(store,deps);
  const partial=readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers[0]!;
  expect(partial).toMatchObject({weeklyPp:expect.any(Number),bound:"approx",floor:null});
  store.transaction(()=>{
    store.db.query("UPDATE usage_meta SET complete=1,pending_bytes=0 WHERE singleton=1").run();
    store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
      .run(hour+1,conversationDigest("work"),"claude-sonnet-5","standard","claude:a","claude");
    store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?) ON CONFLICT(key) DO UPDATE SET at=at+1").run(ownerKey,USAGE_NOW+1);
  });
  await refreshTaskLimitSpend(store,deps);
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers[0]).toMatchObject({bound:"approx",floor:null});
});

test("a finalized task retains its persisted spend after hourly retention and an unrelated rate change", async () => {
  const oldHour=Math.floor((USAGE_NOW-91*DAY)/HOUR), now=USAGE_NOW+3*DAY, currentHour=Math.floor(now/HOUR);
  const oldTask={...task("old"),createdAt:new Date(USAGE_NOW-95*DAY).toISOString()};
  const deps=world([oldTask]); deps.now=()=>now;
  const row=store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  row.run("old","claude:a","claude",1_000_000,0,2,2,4,null,null,null,null,oldHour,oldHour,null,USAGE_NOW);
  const ownerKey=`c:${conversationDigest("work")}`;
  store.db.query("INSERT INTO task_spend_owners VALUES(?,?)").run(ownerKey,"old");
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(oldHour,"expired","claude-sonnet-5","standard","claude:a","claude");
  store.db.query(`UPDATE limit_spend_meta SET seed='done',task_revision=1,task_key='',pipeline_revision=1,pipeline_key='',pipeline_seed='done',
    aggregate_schema=2,rate_schema=${LIMIT_RATE_SCHEMA},rates_hour=?`).run(currentHour);
  store.db.query("INSERT INTO limit_spend_rate_changes VALUES(?,?, '')").run("claude:a",new Date(now).toISOString().slice(0,10));
  store.transaction(()=>maintainUsage(store.db,now,"Europe/Kyiv"));
  expect(store.db.query("SELECT * FROM usage_hours WHERE conversation='expired'").all()).toEqual([]);
  await refreshTaskLimitSpend(store,deps);
  const provider=readTaskLimitSpend(store.db,["old"],{canChoose:true},deps).tasks.old!.providers[0]!;
  expect(provider).toMatchObject({weeklyPp:4,tokens:1_000_000,bound:"approx"});
  expect(store.db.query("SELECT * FROM limit_spend_rate_changes").all()).toEqual([]);
  const day=new Date(currentHour*HOUR).toISOString().slice(0,10);
  store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run("claude:a","weekly",day,2,20,10,"own","max",1,now);
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(currentHour,conversationDigest("work"),"claude-sonnet-5","standard","claude:a","claude");
  store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?)").run(ownerKey,now+1);
  await refreshTaskLimitSpend(store,deps);
  const afterNewUsage=readTaskLimitSpend(store.db,["old"],{canChoose:true},deps).tasks.old!.providers[0]!;
  expect(afterNewUsage.tokens).toBe(2_000_000);
  expect(afterNewUsage.weeklyPp).toBeGreaterThan(4);
});

test("legacy aggregate rows stay hidden until bounded migration replaces unsupported window zeroes", async () => {
  const tasks=[task("a")],deps=world(tasks);
  commit("legacy");
  store.db.query("INSERT INTO task_spend_owners VALUES(?,?)").run(`c:${conversationDigest("work")}`,"a");
  store.db.query("DELETE FROM limit_spend_dirty");
  store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("a","claude:a","claude",120,120,0,0,null,USAGE_NOW/1000-1000,0,null,null,Math.floor(USAGE_NOW/3600000),Math.floor(USAGE_NOW/3600000),null,USAGE_NOW);
  store.db.query("UPDATE limit_spend_meta SET aggregate_schema=1,aggregate_cursor='',seed='done',task_revision=1,task_key='',pipeline_revision=1,pipeline_seed='done',rates_hour=?")
    .run(Math.floor(USAGE_NOW/3600000));
  const depsWithWindow={...deps,observations:()=>new Map([["claude:a",{session:null,weekly:{usedPercent:50,resetsAt:USAGE_NOW/1000+6*86400},plan:"max",capturedAt:USAGE_NOW/1000}]])};
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},depsWithWindow).tasks).toEqual({});
  await refreshTaskLimitSpend(store,depsWithWindow);
  expect(store.db.query<{aggregate_schema:number},[]>("SELECT aggregate_schema FROM limit_spend_meta").get()!.aggregate_schema).toBe(2);
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},depsWithWindow).tasks.a!.providers[0]!.accounts![0]!.week!.taskPp).toBeNull();
});


test("a failed rate refresh retries durably without advancing its hourly gate",async()=>{
  const deps=world([task("a",["work"])]);
  deps.history=()=>{throw new Error("fixture history unavailable");};
  await expect(refreshTaskLimitSpend(store,deps)).rejects.toThrow("fixture history unavailable");
  expect(store.db.query<{rates_hour:number},[]>("SELECT rates_hour FROM limit_spend_meta").get()!.rates_hour).toBe(-1);
  expect(store.db.query<{rate_schema:number},[]>("SELECT rate_schema FROM limit_spend_meta").get()!.rate_schema).toBeLessThan(LIMIT_RATE_SCHEMA);
  store.close(); store = ActivityStore.open(path.join(root, "records.sqlite"));
  deps.history=()=>({series:{}}); await refreshTaskLimitSpend(store,deps);
  expect(store.db.query<{rates_hour:number},[]>("SELECT rates_hour FROM limit_spend_meta").get()!.rates_hour).toBe(Math.floor(USAGE_NOW/3600000));
  expect(store.db.query<{rate_schema:number},[]>("SELECT rate_schema FROM limit_spend_meta").get()!.rate_schema).toBe(LIMIT_RATE_SCHEMA);
});

test("corrected Codex history invalidates frozen rates in bounded pages across reopen and recalibrates task spend", async () => {
  const now = Date.parse("2026-10-18T12:00:00Z"), day = Date.parse("2026-10-17T00:00:00Z");
  const deps = world([task("a", ["work"])]); deps.now = () => now;
  deps.observations = () => new Map([["codex:a", { session: null, weekly: null, plan: "pro", capturedAt: now / 1000 }]]);
  deps.history = () => ({ series: { "codex|a|weekly": [
    { t: (day - 6 * DAY) / 1000, remaining: 90 }, { t: (day + HOUR) / 1000, remaining: 70 },
    { t: day / 1000 + 86400 - 60, remaining: 70 }, { t: now / 1000, remaining: 70 },
  ] } });
  const put = store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 201; i++) put.run("codex:retired", "weekly", new Date(now - (10 + i) * DAY).toISOString().slice(0,10), 99, 99, 1, "own", "pro", 1, now);
  put.run("codex:a", "weekly", "2026-10-17", 99, 99, 1, "own", "pro", 1, now);
  put.run("claude:unrelated", "weekly", "2026-01-01", 7, 14, 2, "own", "max", 1, now);
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(day / HOUR, conversationDigest("work"), "gpt-6.1-sol", "standard", "codex:a", "codex");
  store.db.query("UPDATE usage_meta SET complete=1,pending_bytes=0,counted_from=?").run(now - 8 * DAY);
  store.db.query("UPDATE limit_spend_meta SET rate_schema=3,rates_hour=?").run(Math.floor(now/HOUR));
  await refreshTaskLimitSpend(store, deps);
  expect(store.db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM usage_limit_rates WHERE account LIKE 'codex:%'").get()!.n).toBe(2);
  expect(store.db.query<{rate_schema:number},[]>("SELECT rate_schema FROM limit_spend_meta").get()!.rate_schema).toBe(3);
  store.close(); store = ActivityStore.open(path.join(root, "records.sqlite"));
  for (let i = 0; i < 4; i++) await refreshTaskLimitSpend(store, deps);
  expect(store.db.query<{rate_schema:number},[]>("SELECT rate_schema FROM limit_spend_meta").get()!.rate_schema).toBe(LIMIT_RATE_SCHEMA);
  const row = store.db.query<{rise:number;rate:number;frozen:number},[]>("SELECT rise,rate,frozen FROM usage_limit_rates WHERE account='codex:a' AND window='weekly' AND day='2026-10-17'").get()!;
  expect(row.rise).toBe(20); expect(row.rate).toBeGreaterThan(0); expect(row.rate).not.toBe(99); expect(row.frozen).toBe(1);
  expect(store.db.query("SELECT * FROM usage_limit_rates WHERE account='codex:retired'").all()).toEqual([]);
  expect(store.db.query<{rate:number},[]>("SELECT rate FROM usage_limit_rates WHERE account='claude:unrelated' AND day='2026-01-01'").get()!.rate).toBe(7);
  const result = readTaskLimitSpend(store.db, ["a"], { canChoose: true }, deps).tasks.a!.providers[0]!;
  expect(result.weeklyPp).toBeCloseTo(20);
});

test("rate correction discards saved partial calculations across restart", async () => {
  const now = USAGE_NOW, deps = world([task("a", ["work"])]), hour = Math.floor(now / HOUR) - 1;
  const ownerKey = `c:${conversationDigest("work")}`;
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(hour, conversationDigest("work"), "gpt-6.1-sol", "standard", "codex:a", "codex");
  store.db.query("INSERT INTO task_spend_owners VALUES(?,?)").run(ownerKey, "a");
  store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?)").run("t:a", now);
  store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("codex:a", "weekly", "2026-10-17", 99, 99, 1, "own", "pro", 1, now);
  store.db.query("UPDATE limit_spend_meta SET rate_schema=3,rates_hour=?").run(Math.floor(now / HOUR));
  const oldResult = [{ task: "a", account: "codex:a", engine: "codex", tokens: 50_000_000, unpriced_tokens: 0,
    weight: 100_000, rated_weight: 100_000, weekly_pp: 9_900_000, window_start: null, window_pp: null,
    session_start: null, session_pp: null, first_hour: hour, last_hour: hour, floor: null, computed_at: now }];
  const stamp = store.db.query<{ at: number }, [string]>("SELECT at FROM limit_spend_dirty WHERE key=?").get("t:a")!.at;
  store.db.query("INSERT INTO task_spend_progress VALUES(?,?,?,?,?,?)")
    .run("a", stamp, JSON.stringify([Math.floor(now / HOUR), true, []]), ownerKey,
      JSON.stringify([hour, "work", "gpt-6.1-sol", "standard", "codex:a"]), JSON.stringify(oldResult));
  store.close(); store = ActivityStore.open(path.join(root, "records.sqlite"));
  await refreshTaskLimitSpend(store, deps);
  const row = store.db.query<{ tokens: number; weekly_pp: number | null; rated_weight: number }, [string]>(
    "SELECT tokens,weekly_pp,rated_weight FROM task_limit_spend WHERE task=? AND account='codex:a'").get("a")!;
  expect(row).toMatchObject({ tokens: 1_000_000, weekly_pp: null, rated_weight: 0 });
  expect(store.db.query("SELECT * FROM task_spend_progress WHERE task='a'").all()).toEqual([]);
});

test("correcting expired Codex rates preserves historical tokens and retires old estimates", async () => {
  const now = USAGE_NOW, oldHour = Math.floor((now - 100 * DAY) / HOUR), currentHour = Math.floor(now / HOUR);
  const deps = world([task("a", ["work"])]), ownerKey = `c:${conversationDigest("work")}`;
  deps.history = () => ({ series: {} });
  store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("a", "codex:a", "codex", 100, 0, 2, 2, 99, null, 99, null, 99, oldHour, oldHour, null, now);
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(currentHour - 1, conversationDigest("work"), "gpt-6.1-sol", "standard", "codex:a", "codex");
  store.db.query("INSERT INTO task_spend_owners VALUES(?,?)").run(ownerKey, "a");
  store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("codex:a", "weekly", new Date(now - 100 * DAY).toISOString().slice(0, 10), 99, 99, 1, "own", "pro", 1, now);
  store.db.query("UPDATE usage_meta SET complete=1,pending_bytes=0,counted_from=?").run(now - 92 * DAY);
  store.db.query(`UPDATE limit_spend_meta SET seed='done',task_revision=1,task_key='',pipeline_revision=1,pipeline_key='',pipeline_seed='done',
    aggregate_schema=2,rate_schema=3,rates_hour=?`).run(currentHour);
  await refreshTaskLimitSpend(store, deps);
  const rows = store.db.query<{ tokens: number; weekly_pp: number | null; rated_weight: number }, []>(
    "SELECT tokens,weekly_pp,rated_weight FROM task_limit_spend WHERE task='a' AND account='codex:a'").all();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ tokens: 1_000_100, weekly_pp: null, rated_weight: 0 });
});

test("rate correction refreshes a task that borrowed a retired account's rate from another day", async () => {
  const deps = world([task("a", ["work"])]), hour = Math.floor(USAGE_NOW / HOUR) - 1;
  store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
    .run(hour, conversationDigest("work"), "gpt-6.1-sol", "standard", "codex:retired", "codex");
  for (let i = 0; i < 4; i++) await refreshTaskLimitSpend(store, deps);
  store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("codex:retired", "weekly", "2026-10-01", 99, 99, 1, "own", "pro", 1, USAGE_NOW);
  store.db.query("UPDATE task_limit_spend SET weekly_pp=99,rated_weight=weight WHERE task='a'").run();
  store.db.query("UPDATE limit_spend_meta SET rate_schema=3 WHERE singleton=1").run();
  await refreshTaskLimitSpend(store, deps);
  const provider = readTaskLimitSpend(store.db, ["a"], { canChoose: true }, deps).tasks.a!.providers[0]!;
  expect(provider.bound).toBe("tokens");
  expect(provider.accounts![0]!.weeklyPp).toBeNull();
});

test("new owner usage after computation is kept dirty and cannot publish the stale total",async()=>{
  const tasks=[task("a",["work"])],deps=world(tasks);
  commit("initial"); for(let i=0;i<4;i++) await refreshTaskLimitSpend(store,deps);
  commit("next");
  let reads=0;
  deps.tasks=ids=>{if(++reads===2)commit("late");return tasks.filter(t=>ids.has(t.id));};
  await refreshTaskLimitSpend(store,deps);
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},world(tasks)).tasks.a!.providers[0]!.tokens).toBe(120);
  expect(store.db.query("SELECT key FROM limit_spend_dirty WHERE key LIKE 't:%'").all()).toHaveLength(1);
  deps.tasks=ids=>tasks.filter(t=>ids.has(t.id));await refreshTaskLimitSpend(store,deps);
  expect(readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers[0]!.tokens).toBe(360);
});


test("finalizing yesterday's rate recomputes tasks that have no usage today",async()=>{
  const hour=3600000,tasks=[task("yesterday",["work"])],deps=world(tasks);
  let now=Date.parse("2026-10-18T00:10:00Z"); deps.now=()=>now;
  commit("yesterday-row");
  store.db.query("UPDATE usage_hours SET model='claude-sonnet-5',hour=?").run(Math.floor(Date.parse("2026-10-17T23:00:00Z")/hour));
  store.db.query("UPDATE usage_meta SET complete=0,pending_bytes=100").run();
  const series={"claude|a|weekly":[{t:Date.parse("2026-10-11T00:00:00Z")/1000,remaining:100},
    {t:Date.parse("2026-10-17T22:00:00Z")/1000,remaining:100},{t:Date.parse("2026-10-17T23:00:00Z")/1000,remaining:80},{t:now/1000,remaining:80}]};
  deps.history=()=>({series}); deps.observations=()=>new Map([["claude:a",{session:null,weekly:{usedPercent:30,resetsAt:Date.parse("2026-10-18T00:00:00Z")/1000+7*86400},plan:"max",capturedAt:now/1000}]]);
  for(let i=0;i<5;i++) await refreshTaskLimitSpend(store,deps);
  const before=store.db.query<{weekly_pp:number},[]>("SELECT weekly_pp FROM task_limit_spend WHERE task='yesterday'").get()!.weekly_pp;
  now+=hour;
  store.db.query("UPDATE usage_meta SET complete=1,pending_bytes=0").run();
  series["claude|a|weekly"].push({t:Date.parse("2026-10-17T23:30:00Z")/1000,remaining:60});
  await refreshTaskLimitSpend(store,deps);
  const after=store.db.query<{weekly_pp:number},[]>("SELECT weekly_pp FROM task_limit_spend WHERE task='yesterday'").get()!.weekly_pp;
  expect(after).toBeCloseTo(before*2);
  expect(store.db.query<{frozen:number},[string]>("SELECT frozen FROM usage_limit_rates WHERE account='claude:a' AND window='weekly' AND day=?").get("2026-10-17")!.frozen).toBe(1);
});


test("provider and account order are stable, with rated accounts before unknown rates",()=>{
  const put=store.db.query("INSERT INTO task_limit_spend(task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,first_hour,last_hour,floor,computed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for(const [account,engine,pp] of [["codex:b","codex",null],["codex:z","codex",2],["codex:a","codex",1],["claude:a","claude",1]] as const) {
    put.run("a",account,engine,100,0,1,pp===null?0:1,pp,null,null,null,null,1,2,null,USAGE_NOW);
  }
  const deps={...world([task("a")]),labels:()=>new Map([["codex:z","Zulu"],["codex:a","Alpha"],["codex:b","Before"]])};
  const providers=readTaskLimitSpend(store.db,["a"],{canChoose:true},deps).tasks.a!.providers;
  expect(providers.map(p=>p.engine)).toEqual(["claude","codex"]);
  expect(providers[1]!.accounts!.map(a=>a.label)).toEqual(["Alpha","Zulu","Before"]);
  expect(providers[1]).toMatchObject({weeklyPp:3,bound:"approx",floor:null});
});

test("one pass resolves at most 500 dirty owners and task selection uses its due index",async()=>{
  const deps=world([]);
  for(let i=0;i<3;i++)await refreshTaskLimitSpend(store,deps);
  store.transaction(()=>{for(let i=0;i<501;i++)store.db.query("INSERT INTO limit_spend_dirty VALUES(?,?)").run(`c:${String(i).padStart(4,"0")}`,USAGE_NOW);});
  await refreshTaskLimitSpend(store,deps);
  expect(store.db.query("SELECT key FROM limit_spend_dirty").all()).toEqual([{key:"c:0500"}]);
  const plan=JSON.stringify(store.db.query(`EXPLAIN QUERY PLAN ${TASK_SPEND_DUE_SQL}`).all());
  expect(plan).toContain("limit_spend_dirty_tasks");expect(plan).not.toContain("TEMP B-TREE");
});

test("an indexed plan fallback prices the unrated days and keeps account metadata owner-only", async () => {
  const { computeTaskRows } = await import("./taskLimitSpend");
  const now = USAGE_NOW, hour = Math.floor(now / HOUR);
  const day = new Date(hour * HOUR).toISOString().slice(0, 10);
  const account = "claude:a";
  const metered = {
    hour, account, conversation: "fixture", model: "claude-opus-5-5", tier: "standard", engine: "claude",
    pipeline: null, role: "builder", requests: 1, input: 20_000_000, cache_read: 0,
    cache_write: 0, cache_write_1h: 0, output: 0, reasoning: 0,
  };
  const rows = computeTaskRows(task("a"), [metered, { ...metered, hour: hour - 24 }], [{
    account, day, window: "weekly", rate: 0.125, weight: 80, rise: 10, source: "own", plan: "max", frozen: 0, computed_at: now,
  }], new Map(), now - 3 * DAY, now, [], "2026-11-26");
  const row = rows[0]!;
  expect(row).toMatchObject({ tokens: 40_000_000, weekly_pp: 10, weight: 160, rated_weight: 80, api_usd: 160 });
  store.db.query(`INSERT INTO task_limit_spend
    (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,window_start,window_pp,session_start,session_pp,
     first_hour,last_hour,floor,computed_at,api_usd,api_priced_tokens,unpriced_models) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.task,row.account,row.engine,row.tokens,row.unpriced_tokens,row.weight,row.rated_weight,row.weekly_pp,row.window_start,row.window_pp,
      row.session_start,row.session_pp,row.first_hour,row.last_hour,row.floor,row.computed_at,row.api_usd,row.api_priced_tokens,row.unpriced_models);
  const put = store.db.query(`INSERT INTO usage_limit_rates (account,window,day,rate,rise,weight,source,plan,frozen,computed_at,plan_tier)
    VALUES(?,'weekly',?,NULL,0,0,'none',?,0,?,?)`);
  put.run(account, "2026-10-10", "pro", now, null);
  put.run(account, "2026-10-11", "max", now, "default_claude_max_20x");
  put.run(account, "2026-10-12", null, now, null);
  put.run(account, "2026-10-13", "unknown", now, null);
  const deps = world([task("a")]);
  deps.observations = () => new Map([[account, { plan: "unknown", session: null, weekly: null, capturedAt: now / 1000 }]]);
  const owner = readTaskLimitSpend(store.db, ["a"], { canChoose: true }, deps).tasks.a!.providers[0]!;
  expect(owner).toMatchObject({ tokens: 40_000_000, weeklyPp: 15, basis: "mixed", apiUsd: 160, apiPricedTokens: 40_000_000,
    bound: "approx", floor: null, outsideBudget: true, accounts: [{ key: account, plan: "max", planTier: "default_claude_max_20x" }] });
  expect(owner.range?.low).toBeCloseTo(7 + 80 / 2300 * 100);
  expect(owner.range?.high).toBeCloseTo(13 + 80 / 900 * 100);
  const member = readTaskLimitSpend(store.db, ["a"], { canChoose: false }, deps).tasks.a!.providers[0]!;
  expect(member).toEqual({ ...owner, accounts: null });
  const queryPlan = store.db.query(`EXPLAIN QUERY PLAN SELECT account,plan,plan_tier FROM usage_limit_rates
    WHERE account IN (?,?) AND plan IS NOT NULL AND lower(trim(plan)) NOT IN ('', 'unknown')
    ORDER BY account,day DESC,computed_at DESC`).all(account,"codex:b");
  expect(JSON.stringify(queryPlan)).toContain("usage_limit_rates_latest_plan");
});

test("plan-history fallback uses indexed top rows as retained history grows", () => {
  const accounts = Array.from({ length: 12 }, (_, index) => `claude:account-${index}`);
  const put = store.db.query(`INSERT INTO task_limit_spend
    (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,first_hour,last_hour,computed_at,api_usd,api_priced_tokens)
    VALUES(?,?,'claude',1000,0,0,0,NULL,1,1,?,0,1000)`);
  for (let index = 0; index < accounts.length; index++) {
    const id = `account-task-${index}`;
    put.run(id, accounts[index]!, USAGE_NOW);
    for (let day = 0; day < 80; day++) {
      store.db.query(`INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at,plan_tier)
        VALUES(?,'weekly',?,NULL,0,0,'none','pro',0,?,'standard')`).run(accounts[index]!,new Date(Date.parse("2026-06-01")+day*DAY).toISOString().slice(0,10),USAGE_NOW+day);
    }
  }
  const deps = world(accounts.map((_, index) => task(`account-task-${index}`)));
  const statements = (ids: string[]) => {
    let count = 0;
    const query = store.db.query.bind(store.db);
    const db = new Proxy(store.db, {
      get(target, property) {
        if (property === "query") return (...args: Parameters<typeof store.db.query>) => {
          count++;
          return query(...args);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof store.db;
    readTaskLimitSpend(db, ids, { canChoose: false }, deps);
    return count;
  };
  const one = statements(["account-task-0"]);
  expect(statements(accounts.map((_, index) => `account-task-${index}`))).toBe(one + 2 * (accounts.length - 1));
  const latest = JSON.stringify(store.db.query(`EXPLAIN QUERY PLAN SELECT plan,plan_tier FROM usage_limit_rates INDEXED BY usage_limit_rates_latest_plan
    WHERE account=? AND plan IS NOT NULL AND lower(trim(plan)) NOT IN ('','unknown') ORDER BY day DESC,computed_at DESC LIMIT 1`).all(accounts[0]));
  expect(latest).toContain("usage_limit_rates_latest_plan");
});

test("a newer different plan does not hide the selected plan's last known tier", () => {
  const now = USAGE_NOW, hour = Math.floor(now / HOUR);
  store.db.query(`INSERT INTO task_limit_spend
    (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,first_hour,last_hour,computed_at,api_usd,api_priced_tokens)
    VALUES('tier-history','claude:a','claude',1000000,0,55,0,NULL,?,?,?,0,1000000)`).run(hour,hour,now);
  const put = store.db.query(`INSERT INTO usage_limit_rates
    (account,window,day,rate,rise,weight,source,plan,frozen,computed_at,plan_tier)
    VALUES('claude:a','weekly',?,NULL,0,0,'none',?,0,?,?)`);
  put.run("2026-11-20", "max", now, "default_claude_max_5x");
  put.run("2026-11-21", "pro", now, "default");
  put.run("2026-11-22", "max", now, null);
  const deps = { ...world([task("tier-history")]), observations: () => new Map() };
  const row = readTaskLimitSpend(store.db,["tier-history"],{canChoose:true},deps).tasks["tier-history"]!.providers[0]!;
  expect(row.accounts?.[0]).toMatchObject({ plan:"max", planTier:"default_claude_max_5x", budget:{low:300,mid:550,high:1100} });
  expect(row.weeklyPp).toBeCloseTo(55 / 550 * 100);
  const plan = JSON.stringify(store.db.query(`EXPLAIN QUERY PLAN SELECT plan,plan_tier FROM usage_limit_rates INDEXED BY usage_limit_rates_plan_tier
    WHERE account=? AND plan=? AND plan_tier IS NOT NULL ORDER BY day DESC,computed_at DESC LIMIT 1`).all("claude:a","max"));
  expect(plan).toContain("usage_limit_rates_plan_tier");
});

test("an API-only price promotion does not invalidate meter calibration and legacy cache writes use the legacy meter unit", async () => {
  const { computeTaskRows } = await import("./taskLimitSpend");
  const { meterCost, meterVersion, estimateVersionAtTime } = await import("./subscriptionEstimate");
  const { pricingDateAt } = await import("./tokenPrices");
  const before = Date.parse("2027-03-01T07:59:00Z"), after = Date.parse("2027-03-01T08:01:00Z");
  expect(pricingDateAt(before)).not.toBe(pricingDateAt(after));
  expect(estimateVersionAtTime(before)).not.toBe(estimateVersionAtTime(after));
  const version = meterVersion();
  expect(meterVersion()).toBe(version);
  expect(meterCost("gpt-6.2-sol","standard","codex",{requests:0,input:0,cacheRead:0,cacheWrite:1_000_000,cacheWrite1h:0,output:0,reasoning:0})).toBe(2);
  const hour = Math.floor(USAGE_NOW/HOUR), day = new Date(hour*HOUR).toISOString().slice(0,10);
  const h = {hour,conversation:"fixture",model:"gpt-6.2-sol",tier:"ultrafast",account:"codex:a",engine:"codex",pipeline:null,role:"builder",
    requests:1,input:1_000_000,cache_read:0,cache_write:0,cache_write_1h:0,output:0,reasoning:0};
  const oldRate = {account:"codex:a",window:"weekly" as const,day,rate:0.01,rise:12,weight:12,source:"own" as const,plan:"pro",plan_tier:null,meter_version:version,frozen:0,computed_at:USAGE_NOW};
  const [row] = computeTaskRows(task("meter-promotion"),[h],[oldRate],new Map(),USAGE_NOW-3*DAY,USAGE_NOW);
  expect(row).toMatchObject({weight:12,rated_weight:12,weekly_pp:0.12});
});

test("a legacy API aggregate with no separable expired-price history is explicitly partial", () => {
  const hour = Math.floor(USAGE_NOW/HOUR);
  store.db.query(`INSERT INTO task_limit_spend
    (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,first_hour,last_hour,computed_at,api_usd,api_priced_tokens,api_history_missing)
    VALUES('legacy-price','claude:a','claude',2000000,0,10,0,?,?,?,5,1000000,1)`).run(hour-100,hour,USAGE_NOW);
  const deps = { ...world([task("legacy-price")]), observations: () => new Map([["claude:a",{plan:"pro",session:null,weekly:null,capturedAt:null}]]) };
  const provider = readTaskLimitSpend(store.db,["legacy-price"],{canChoose:true},deps).tasks["legacy-price"]!.providers[0]!;
  expect(provider).toMatchObject({tokens:2_000_000,apiUsd:5,apiPricedTokens:1_000_000,issues:["historicalPriceCoverage"]});
});

test("repricing preserves the expired part of an aggregate that straddles retention on later refreshes", () => {
  const common: SpendRow = { task:"a", account:"claude:a", engine:"claude", tokens:0, unpriced_tokens:0, weight:0,
    rated_weight:0, weekly_pp:null, window_start:null, window_pp:null, session_start:null, session_pp:null,
    first_hour:10, last_hour:10, floor:null, computed_at:1, api_usd:0, api_priced_tokens:0, unpriced_models:"[]",
    api_expired_usd:0, api_expired_priced_tokens:0, api_history_missing:0 };
  const old = { ...common, tokens:2_000_000, weight:20, rated_weight:20, weekly_pp:2, first_hour:10, last_hour:150,
    api_usd:6, api_priced_tokens:2_000_000, api_expired_usd:5, api_expired_priced_tokens:1_000_000 };
  const rebuilt = { ...common, tokens:1_000_000, weight:10, rated_weight:10, weekly_pp:1, first_hour:120, last_hour:130,
    api_usd:4, api_priced_tokens:1_000_000 };
  const upgraded = retainExpiredContributions([{...rebuilt,api_usd:5}],[old],100,true);
  expect(upgraded[0]).toMatchObject({ tokens:2_000_000, weight:20, rated_weight:20, weekly_pp:2, api_usd:10, api_priced_tokens:2_000_000,
    api_expired_usd:5, api_history_missing:0 });
  expect(retainExpiredContributions([{...rebuilt,api_usd:5}],upgraded,100)[0]).toMatchObject({ tokens:2_000_000, api_usd:10 });
  const legacy = retainExpiredContributions([{...rebuilt,api_usd:5}],[{...old,api_expired_usd:null,api_expired_priced_tokens:0,api_history_missing:1}],100,true)[0]!;
  expect(legacy).toMatchObject({ api_usd:5, api_priced_tokens:1_000_000, api_history_missing:1 });
  const decreased = retainExpiredContributions([{...rebuilt,api_usd:0.5}],[old],100,true)[0]!;
  expect(decreased).toMatchObject({ api_usd:5.5, api_history_missing:0 });
  const fullyRetainedLegacy = retainExpiredContributions([{...rebuilt,api_usd:5,api_priced_tokens:1_000_000}],
    [{...old,tokens:1_000_000,api_usd:5,api_priced_tokens:1_000_000,api_expired_usd:null,api_expired_priced_tokens:0,api_history_missing:1}],100,true)[0]!;
  expect(fullyRetainedLegacy).toMatchObject({ api_usd:5, api_priced_tokens:1_000_000, api_history_missing:0 });
});

test("Enterprise and Edu keep measured fixed-window shares, while unmeasured flexible plans stay explicitly unknown", () => {
  const now=USAGE_NOW, hour=Math.floor(now/HOUR), day=new Date(hour*HOUR).toISOString().slice(0,10);
  const put=store.db.query(`INSERT INTO task_limit_spend
    (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,weekly_pp,first_hour,last_hour,computed_at,api_usd,api_priced_tokens)
    VALUES(?,?,'codex',1000000,0,?,?,?,?,?,?,1,1000000)`);
  put.run("measured","codex:enterprise",10,10,2,hour,hour,now);
  put.run("unmeasured","codex:edu",10,0,null,hour,hour,now);
  for (const [account,plan] of [["codex:enterprise","Enterprise"],["codex:edu","Edu"]] as const) {
    store.db.query("INSERT INTO usage_limit_rates(account,window,day,rate,rise,weight,source,plan,frozen,computed_at) VALUES(?,'weekly',?,1,10,10,'own',?,0,?)")
      .run(account,day,plan,now);
  }
  const tasks=[task("measured"),task("unmeasured")],deps={...world(tasks),observations:()=>new Map()};
  const measured=readTaskLimitSpend(store.db,["measured"],{canChoose:true},deps).tasks.measured!.providers[0]!;
  const unmeasured=readTaskLimitSpend(store.db,["unmeasured"],{canChoose:true},deps).tasks.unmeasured!.providers[0]!;
  expect(measured).toMatchObject({weeklyPp:2,bound:"approx",issues:[]});
  expect(unmeasured).toMatchObject({bound:"tokens",issues:["noFixedLimit"],accounts:[{weeklyPp:null,plan:"Edu"}]});
});

test("a price version change queues at most 200 stored tasks at a time and reprices retained hours after reopening", async () => {
  const { estimateVersionAtTime } = await import("./subscriptionEstimate");
  const priceNow = Date.parse("2026-11-26T12:00:00Z");
  const estimateVersion = estimateVersionAtTime(priceNow);
  const tasks = Array.from({ length: 201 }, (_, i) => task(`priced-${String(i).padStart(3, "0")}`, ["work"]));
  const deps = world(tasks);
  deps.now = () => priceNow;
  const ownerKey = `c:${conversationDigest("work")}`;
  const hour = Math.floor(USAGE_NOW / HOUR), currentHour = Math.floor(priceNow/HOUR);
  store.transaction(() => {
    store.db.query(`UPDATE limit_spend_meta SET seed='done',task_revision=1,pipeline_revision=1,pipeline_seed='done',
      aggregate_schema=2,rate_schema=?,rates_hour=?,estimate_version='previous'`).run(LIMIT_RATE_SCHEMA, currentHour);
    const put = store.db.query(`INSERT INTO task_limit_spend
      (task,account,engine,tokens,unpriced_tokens,weight,rated_weight,first_hour,last_hour,floor,computed_at,api_usd,api_priced_tokens)
      VALUES(?,'claude:a','claude',1000000,0,2,0,?,?,'uncounted',?,99,1000000)`);
    const own = store.db.query("INSERT INTO task_spend_owners VALUES(?,?)");
    for (const task of tasks) {
      put.run(task.id, hour, hour, USAGE_NOW);
      own.run(ownerKey, task.id);
    }
    store.db.query("INSERT INTO usage_hours VALUES('',?,?,?,?,?,?,NULL,'builder','operator',NULL,NULL,1,1000000,0,0,0,0,0)")
      .run(hour, conversationDigest("work"), "claude-sonnet-5-5", "standard", "claude:a", "claude");
  });
  const meta = () => store.db.query("SELECT estimate_version,estimate_cursor FROM limit_spend_meta").get();
  expect((await refreshTaskLimitSpend(store, deps)).tasks).toBe(100);
  expect(meta()).toEqual({ estimate_version: estimateVersion, estimate_cursor: "priced-199" });
  const provider = (id: string) => readTaskLimitSpend(store.db, [id], { canChoose: false }, deps).tasks[id]!.providers[0]!;
  expect(provider("priced-000")).toMatchObject({ tokens: 1_000_000, apiUsd: 2, floor: null, bound: "tokens" });
  expect(provider("priced-200")).toMatchObject({ tokens: 1_000_000, apiUsd: 99, floor: null, bound: "tokens" });
  store.close();
  store = ActivityStore.open(path.join(root, "records.sqlite"));
  expect((await refreshTaskLimitSpend(store, deps)).tasks).toBe(100);
  expect(meta()).toEqual({ estimate_version: estimateVersion, estimate_cursor: null });
  expect((await refreshTaskLimitSpend(store, deps)).tasks).toBe(1);
  expect(provider("priced-200")).toMatchObject({ tokens: 1_000_000, apiUsd: 2, floor: null, bound: "tokens" });
});
