import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgeSelectionPage, installPipelineControllerSchedule, selectPipelineHandoffWaits, selectPipelineTickWork, type PipelineTickWork } from "./pipelineControllerSchedule";
import { checkpointLaunches } from "./pipelineControllerIndex";
import { initializeStateCollections, SqliteStateCollection, wakePipelineReport } from "./sqliteStateStore";

test.each([100, 50_000])("due selection seeks past the cursor without statistics with %i rows", size => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE state_rows (
      collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT
    );
    CREATE TABLE pipeline_controller_work (row_key TEXT);`);
    installPipelineControllerSchedule(db, process.env.TMPDIR!);
    const insert = db.query("INSERT INTO pipeline_tick_work(row_key,row_order,generation,dirty,due_at,attempt_cursor) VALUES (?, ?, 1, ?, ?, 0)");
    db.transaction(() => {
      for (let i = 0; i < size; i++) insert.run(`due-${i}`, i, 0, 125);
      insert.run("dirty-peer", size, 1, 0);
    })();
    const previous = size - 3;
    db.query("UPDATE pipeline_tick_priority_cursor SET due_at=125,row_order=?,row_key=? WHERE kind='due'").run(previous, `due-${previous}`);
    db.query("UPDATE pipeline_tick_cursor SET row_order=?,row_key='dirty-peer' WHERE id=1").run(size);

    const duePlans: string[] = [];
    const traced = {
      query(sql: string) {
        const statement = db.query(sql);
        return {
          get: () => statement.get(),
          all: (...args: Array<string | number>) => {
            if (sql.includes("WHERE dirty=0 AND due_at")) {
              const plan = db.query<{ detail: string }, Array<string | number>>("EXPLAIN QUERY PLAN " + sql).all(...args);
              duePlans.push(...plan.map(row => row.detail));
            }
            return statement.all(...args);
          },
        };
      },
    } as unknown as Database;
    expect(db.query("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'").get()).toBeNull();
    expect(selectPipelineTickWork(traced, 130, [], 4).map(row => row.row_key)).toEqual([
      `due-${size - 2}`, `due-${size - 1}`, "due-0", "dirty-peer",
    ]);
    expect(selectPipelineTickWork(db, 130, ["due-2"], 3, ["missing", "due-2", "due-4", "due-3"]).map(row => row.row_key))
      .toEqual(["due-4", "due-3", `due-${size - 2}`]);
    expect(duePlans).toEqual(expect.arrayContaining([expect.stringMatching(/SEARCH .*pipeline_tick_clean_due .*\(due_at,row_order,row_key\)>/)]));
    expect(duePlans.some(detail => /TEMP B-TREE|pipeline_tick_dirty|SCAN pipeline_tick_work/.test(detail))).toBe(false);
  } finally {
    db.close();
  }
});

test("the handoff index restores capped, ordered waits from existing rows and follows their changes", () => {
  const db = new Database(":memory:");
  const prefix = "passed-stage handoff waiting for the publication pool since ";
  const oldest = "2026-10-29T08:00:00.000Z";
  const younger = "2026-10-29T08:00:01.000Z";
  try {
    db.exec(`CREATE TABLE state_rows (
      collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT
    );
    CREATE TABLE pipeline_controller_work (row_key TEXT);`);
    const insert = db.query("INSERT INTO state_rows VALUES ('pipelines', ?, 1, 1, ?)");
    const row = (since: string) => ({ state: "running", cursor: { state: "committing" }, stateDetail: prefix + since });
    insert.run("younger", JSON.stringify(row(younger)));
    insert.run("tie-second", JSON.stringify(row(oldest)));
    insert.run("tie-first", JSON.stringify(row(oldest)));
    insert.run("hidden", JSON.stringify({ ...row(oldest), hiddenAt: oldest }));
    insert.run("closed", JSON.stringify({ ...row(oldest), closedAt: oldest }));
    installPipelineControllerSchedule(db, process.env.TMPDIR!);
    expect(selectPipelineHandoffWaits(db, prefix, [], 2)).toEqual([["tie-first", oldest], ["tie-second", oldest]]);
    expect(selectPipelineHandoffWaits(db, prefix, ["tie-first"], 2)).toEqual([["tie-second", oldest], ["younger", younger]]);
    db.query("UPDATE state_rows SET value_json=json_set(value_json, '$.state', 'paused') WHERE row_key='tie-first'").run();
    expect(selectPipelineHandoffWaits(db, prefix, [], 2)).toEqual([["tie-second", oldest], ["younger", younger]]);
  } finally {
    db.close();
  }
});

type ProvisioningLane = { id: string; createdAt: string; state: string; runs: unknown[]; hiddenAt?: string;
  provisioningJob?: { version: 1; kind: "provision"; status: string; step: string; since: number; deadlineAt: number; retryAt?: number } };

/** The overdue lanes still owe host reaping. */
async function provisioningBacklog(lanes: ProvisioningLane[], backlogSize: number, base: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provisioning-priority-"));
  const filename = path.join(dir, "state.sqlite");
  const options = { collection: "pipelines", schemaVersion: 1, busyMessage: "busy", key: (row: ProvisioningLane) => row.id,
    decode: (raw: unknown) => raw as ProvisioningLane, clone: (row: ProvisioningLane) => structuredClone(row) };
  const backlog: ProvisioningLane[] = Array.from({ length: backlogSize }, (_, n) => ({
    id: `done-${String(n).padStart(4, "0")}`, createdAt: "2026-12-18T00:00:00.000Z", state: "completed", runs: [],
  }));
  initializeStateCollections(filename, [{ ...options, migrationId: "backlog", loadRecords: () => [...backlog, ...lanes] }]);
  const store = new SqliteStateCollection<ProvisioningLane>(filename, options);
  const db = new Database(filename, { readonly: true });
  const work = db.query<PipelineTickWork, []>("SELECT * FROM pipeline_tick_work ORDER BY row_order,row_key").all();
  db.close();
  // Earlier passes acknowledged every lane. The backlog has been overdue for
  // minutes; a provisioning lane's due time is its own retry or deadline.
  for (const [index, row] of work.entries()) {
    const lane = lanes.find(item => item.id === row.row_key);
    const job = lane?.provisioningJob;
    await store.acknowledgePipelineTick(row, -1, job ? job.retryAt ?? job.deadlineAt : base - 600_000 + index * 1_000);
  }
  const cursors = () => {
    const read = new Database(filename, { readonly: true });
    try {
      return { fair: read.query("SELECT row_order,row_key FROM pipeline_tick_cursor").get(),
        priority: read.query("SELECT kind,due_at,row_order,row_key FROM pipeline_tick_priority_cursor ORDER BY kind").all() };
    } finally { read.close(); }
  };
  return { store, filename, cursors, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("only the current unreported conversation wakes, retries once and leaves settled rows alone", async () => {
  const now = 1_800_000_000_000;
  const lane = { id: "current", createdAt: "2026-12-18T00:00:01.000Z", state: "running",
    cursor: { stageId: "build", state: "running" }, runs: [{ stageId: "build", attempts: [
      { n: 1, state: "running", conversationId: "old" }, { n: 2, state: "running", conversationId: "current" },
    ] }] };
  const { store, filename, cleanup } = await provisioningBacklog([lane], 12, now);
  const db = new Database(filename);
  try {
    const wake = (id: string) => wakePipelineReport(filename, id);
    const picked = (at: number) => store.pipelineTickWork(at, [], 4)[0]!;
    await wake("old");
    expect(store.pipelineReportDue(now)).toBe(false);
    await wake("current");
    expect(picked(now)).toMatchObject({ row_key: lane.id, priority: "report" });
    await store.recordPipelineTickSelection(picked(now), now);
    expect(store.pipelineReportDue(now + 1999)).toBe(false);
    expect(picked(now + 2000)).toMatchObject({ row_key: lane.id, priority: "report" });
    await store.recordPipelineTickSelection(picked(now + 2000), now + 2000);
    expect(store.pipelineReportDue(now + 60_000)).toBe(false);
    await wake("current");
    expect(store.pipelineReportDue(now + 3000)).toBe(true);
    db.exec("UPDATE state_rows SET value_json=json_set(value_json,'$.state','completed') WHERE collection='pipelines' AND row_key='current'");
    const version = () => db.query("PRAGMA data_version").get();
    const before = version();
    await wake("current");
    expect(store.pipelineReportDue(now + 60_000)).toBe(false);
    expect(picked(now).priority).toBeUndefined();
    expect(version()).toEqual(before);
  } finally { db.close(); cleanup(); }
});

test("turn end overtakes overdue peers and a stale ack, then retries a lost wake without starving the walk", async () => {
  const now = 1_800_000_000_000;
  const lanes = ["a", "b", "c"].map(id => ({
    id, createdAt: "2026-12-18T00:00:01.000Z", state: "running", cursor: { stageId: "build", state: "running" },
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", conversationId: "worker-" + id, report: { seq: 1 } }] }],
  }));
  const fixture = await provisioningBacklog(lanes, 80, now);
  const { store } = fixture;
  try {
    const first = store.pipelineTickWork(now, [], 4);
    expect(first.map(item => item.priority)).toEqual(["report", "report", undefined, undefined]);
    expect(first[2]!.row_key.startsWith("done-")).toBe(true);
    const stale = first[1]!;
    await store.recordPipelineTickSelection(stale, now);
    await wakePipelineReport(fixture.filename, "worker-b");
    await store.acknowledgePipelineTick(stale, -1, now + 30_000);
    const next = store.pipelineTickWork(now + 1, [], 4);
    expect(next[0]).toMatchObject({ row_key: "b", priority: "report" });
    expect(store.pipelineTickWork(now + 1, ["b"], 4).some(row => row.row_key === "b")).toBe(false);
    for (const row of next) await store.recordPipelineTickSelection(row, now + 1);
    const remaining = store.pipelineTickWork(now + 2, [], 4);
    expect(remaining[0]).toMatchObject({ row_key: "c", priority: "report" });
    await store.recordPipelineTickSelection(remaining[0]!, now + 2);
    await wakePipelineReport(fixture.filename, "old-worker");
    expect(store.pipelineReportDue(now + 2_000)).toBe(false);
    expect(store.pipelineReportDue(now + 2_001)).toBe(true);
    expect(store.pipelineTickWork(now + 2_001, [], 4).slice(0, 2).map(row => row.row_key)).toEqual(["a", "b"]);
  } finally { fixture.cleanup(); }
});

test("the first ended turn keeps its place across restart and sustained lower-key arrivals", async () => {
  const now = 1_800_000_000_000;
  const lanes = ["z", ...Array.from({ length: 42 }, (_, i) => `a-${i}`)].map(id => ({
    id, createdAt: "2026-12-18T00:00:01.000Z", state: "running", cursor: { stageId: "build" },
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", conversationId: id }] }],
  }));
  const { store, filename, cleanup } = await provisioningBacklog(lanes, 400, now);
  const db = new Database(filename);
  try {
    const child = Bun.spawn([process.execPath, "-e", `import { wakePipelineReport } from "./src/lib/state/sqliteStateStore";
      await wakePipelineReport(process.argv[1], "z");`, filename], { stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, out, err }).toEqual({ exit: 0, out: "", err: "" });
    const served: string[] = [];
    for (let pass = 1; pass <= 22; pass++) {
      for (const lane of lanes.slice(pass * 2 - 1, pass * 2 + 1)) await wakePipelineReport(filename, lane.id);
      if (pass === 1) {
        await wakePipelineReport(filename, "z");
        db.exec(`UPDATE state_rows SET value_json=json_set(value_json,'$.runs[0].attempts[0].report',json_object('seq',1))
          WHERE collection='pipelines' AND row_key='z'`);
      }
      const at = now + pass * 1_000;
      for (const row of store.pipelineTickWork(at, [], 4)) {
        await store.recordPipelineTickSelection(row, at);
        if (row.priority !== "report") continue;
        served.push(row.row_key);
        db.query(`UPDATE state_rows SET value_json=json_set(value_json,'$.state','completed')
          WHERE collection='pipelines' AND row_key=?`).run(row.row_key);
      }
    }
    expect(served).toEqual(lanes.map(lane => lane.id));
  } finally { db.close(); cleanup(); }
});

test("a due provisioning retry is served in the next pass behind an overdue backlog, from a reopened store", async () => {
  const base = 1_800_000_000_000;
  const retryAt = base + 5_000;
  const lane: ProvisioningLane = { id: "zz-provisioning", createdAt: "2026-12-18T00:00:01.000Z", state: "provisioning", runs: [],
    provisioningJob: { version: 1, kind: "provision", status: "waiting", step: "waitingForTurn", since: base, deadlineAt: retryAt, retryAt } };
  const fixture = await provisioningBacklog([lane], 300, base);
  try {
    // A reopened store reads the same database; nothing about the priority lives in memory.
    const store = new SqliteStateCollection<ProvisioningLane>(fixture.filename, { collection: "pipelines", schemaVersion: 1,
      busyMessage: "busy", key: row => row.id, decode: raw => raw as ProvisioningLane, clone: row => structuredClone(row) });
    let servedAt: number | null = null;
    let cursorsAroundService: Array<ReturnType<typeof fixture.cursors>> = [];
    // One pass per second, four lanes per pass, as the controller runs them.
    for (let now = base; now < base + 600_000 && servedAt === null; now += 1_000) {
      for (const work of store.pipelineTickWork(now, [], 4)) {
        const before = work.row_key === lane.id ? fixture.cursors() : null;
        await store.recordPipelineTickSelection(work, now);
        if (before) {
          servedAt = now;
          cursorsAroundService = [before, fixture.cursors()];
          continue;
        }
        await store.acknowledgePipelineTick(work, -1, now + 30_000);
      }
    }
    expect(servedAt).not.toBeNull();
    expect(servedAt!).toBeGreaterThanOrEqual(retryAt);
    expect(servedAt! - retryAt).toBeLessThanOrEqual(1_000);
    // The priority pick leaves the fair and due walks where they were.
    expect(cursorsAroundService[1]).toEqual(cursorsAroundService[0]!);
  } finally { fixture.cleanup(); }
});

test("provisioning priority is capped per pass and skips parked, excluded, hidden and finished jobs", async () => {
  const base = 1_800_000_000_000;
  const job = (status: string, at: number) => ({ version: 1 as const, kind: "provision" as const, status, step: "waitingForTurn",
    since: base - 10_000, deadlineAt: at, ...(status === "waiting" ? { retryAt: at } : {}) });
  const lanes: ProvisioningLane[] = [
    { id: "p-due-1", createdAt: "2026-12-18T00:00:01.000Z", state: "provisioning", runs: [], provisioningJob: job("waiting", base - 3_000) },
    { id: "p-due-2", createdAt: "2026-12-18T00:00:02.000Z", state: "provisioning", runs: [], provisioningJob: job("waiting", base - 2_000) },
    { id: "p-due-3", createdAt: "2026-12-18T00:00:03.000Z", state: "provisioning", runs: [], provisioningJob: job("running", base - 1_000) },
    { id: "p-excluded", createdAt: "2026-12-18T00:00:04.000Z", state: "provisioning", runs: [], provisioningJob: job("waiting", base - 9_000) },
    { id: "p-future", createdAt: "2026-12-18T00:00:05.000Z", state: "provisioning", runs: [], provisioningJob: job("waiting", base + 60_000) },
    { id: "p-parked", createdAt: "2026-12-18T00:00:06.000Z", state: "provisioning", runs: [], provisioningJob: job("parked", base - 9_000) },
    { id: "p-hidden", createdAt: "2026-12-18T00:00:07.000Z", state: "provisioning", runs: [], hiddenAt: "2026-12-18T00:00:08.000Z",
      provisioningJob: job("waiting", base - 9_000) },
    { id: "p-started", createdAt: "2026-12-18T00:00:09.000Z", state: "running", runs: [], provisioningJob: job("waiting", base - 9_000) },
  ];
  const fixture = await provisioningBacklog(lanes, 50, base);
  try {
    const first = fixture.store.pipelineTickWork(base, ["p-excluded"], 4);
    expect(first.slice(0, 2).map(row => row.row_key)).toEqual(["p-due-1", "p-due-2"]);
    expect(first.slice(0, 2).every(row => row.priority === "provisioning")).toBe(true);
    // The ordinary walk keeps the rest of the pass, so the backlog still moves.
    expect(first.slice(2).map(row => row.row_key).every(key => key.startsWith("done-"))).toBe(true);
    expect(first.slice(2).some(row => row.priority)).toBe(false);
    for (const row of first) await fixture.store.recordPipelineTickSelection(row, base);
    for (const row of first.slice(0, 2)) await fixture.store.acknowledgePipelineTick(row, -1, base + 5_000);
    const second = fixture.store.pipelineTickWork(base, ["p-excluded"], 4);
    expect(second.filter(row => row.priority === "provisioning").map(row => row.row_key)).toEqual(["p-due-3"]);
    // A pass with one lane of budget leaves it to the ordinary walk.
    expect(fixture.store.pipelineTickWork(base, ["p-excluded"], 1).some(row => row.priority)).toBe(false);
    const never = ["p-excluded", "p-future", "p-parked", "p-hidden", "p-started"];
    for (let now = base; now < base + 30_000; now += 1_000) {
      expect(fixture.store.pipelineTickWork(now, ["p-excluded"], 4)
        .filter(row => row.priority === "provisioning" && never.includes(row.row_key))).toEqual([]);
    }
  } finally { fixture.cleanup(); }
});

test("a legacy queue preserves cursors, skips clean parked history and wakes on writes, deadlines and grants", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE state_rows(collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT);
      CREATE TABLE pipeline_controller_work(row_key TEXT);
      CREATE TABLE pipeline_tick_work(row_key TEXT PRIMARY KEY, row_order INTEGER, generation INTEGER,
        dirty INTEGER DEFAULT 1, due_at INTEGER DEFAULT 0, attempt_cursor INTEGER DEFAULT 0);
      INSERT INTO pipeline_tick_work VALUES('parked',1,12,0,500,7)`);
    installPipelineControllerSchedule(db, process.env.TMPDIR!);
    expect(selectPipelineTickWork(db, 100, [], 1)[0]).toMatchObject({ generation: 12, attempt_cursor: 7, due_at: 500 });
    db.exec(`UPDATE pipeline_tick_work SET parked=1;
      WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<150)
      INSERT INTO pipeline_tick_work SELECT 'parked-'||i,i,1,0,600,0,1 FROM n`);
    expect(selectPipelineTickWork(db, 499, [], 4)).toEqual([]);
    expect(selectPipelineTickWork(db, 499, [], 1, ["parked-100"])[0]?.row_key).toBe("parked-100");
    expect(selectPipelineTickWork(db, 500, [], 1)[0]?.row_key).toBe("parked");
    db.exec(`INSERT INTO state_rows VALUES('pipelines','parked',1,2,'{"state":"needs_decision"}')`);
    expect(selectPipelineTickWork(db, 100, [], 1)[0]).toMatchObject({ row_key: "parked", dirty: 1 });
    db.exec("INSERT INTO pipeline_tick_work VALUES('running',151,13,0,500,0,0)");
    expect(selectPipelineTickWork(db, 100, ["parked"], 1)[0]?.row_key).toBe("running");
    installPipelineControllerSchedule(db, process.env.TMPDIR!);
    expect(selectPipelineTickWork(db, 499, ["parked","running"], 1)).toEqual([]);
  } finally { db.close(); }
});

test("forge indexes page tied orders, include hidden custody and drop withdrawn candidates", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE state_rows(collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT);
      CREATE TABLE pipeline_controller_work(row_key TEXT);`);
    installPipelineControllerSchedule(db, process.env.TMPDIR!);
    const insert = db.query("INSERT INTO state_rows VALUES (?, ?, 1, 1, ?)");
    const add = (id: string, fields: object, collection = "pipelines") =>
      insert.run(collection, id, JSON.stringify({ state: "paused", ...fields }));
    for (let i = 0; i < 150; i++) add("parked-" + i, {});
    for (let i = 10; i < 26; i++) add("closed-" + i, { state: "completed" });
    add("foreign", { state: "completed", merge: {} }, "other");
    add("draft", { delivery: { active: true, publish: "enabled", target: { pr: 1 } } });
    add("hidden", { hiddenAt: "yesterday", merge: { effectUncertain: true } });
    add("parent", { refreshOf: { pipelineId: "hidden" } });
    add("pending", { delivery: { pendingPullRequestRefresh: {} } });
    add("recovery", { merge: { state: "merged", postMergeWatch: {} } });
    add("held", { mergeHeldBy: "creator" });
    add("task", { finishesTaskIds: ["project"] });
    const page = (kind: Parameters<typeof forgeSelectionPage>[1], key = "") =>
      forgeSelectionPage(db, kind, 1, key).map(row => row.row_key);
    expect(page("admission")).toHaveLength(16);
    expect(page("admission", "closed-25")).toEqual(["draft", "hidden", "parent", "pending", "recovery"]);
    expect(page("queue")).toEqual(["hidden", "parent", "recovery"]);
    expect(page("holds")).toEqual(["held"]);
    expect(page("recovery")).toEqual(["recovery"]);
    expect(page("finishes")).toEqual(["task"]);
    db.exec("UPDATE state_rows SET value_json='{}' WHERE row_key='hidden'");
    expect(page("queue")).toEqual(["parent", "recovery"]);
    const work = db.query("SELECT * FROM pipeline_tick_work ORDER BY row_key").all();
    const indexes = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='index'
      AND (name LIKE 'pipeline_forge_%' OR name='pipeline_tick_fair') ORDER BY name`).all();
    expect(indexes.length).toBe(7);
    for (const { name } of indexes) {
      db.exec(`DROP INDEX ${name}`);
      installPipelineControllerSchedule(db, process.env.TMPDIR!);
      expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)).toEqual({ name });
      expect(db.query("SELECT * FROM pipeline_tick_work ORDER BY row_key").all()).toEqual(work);
    }
  } finally { db.close(); }
});

test("report deadlines survive an index repair and a malformed peer, and a lost trigger rebuilds them", () => {
  const db = new Database(":memory:");
  const install = () => installPipelineControllerSchedule(db, process.env.TMPDIR!);
  const waits = () => db.query("SELECT row_key,due_at FROM pipeline_report_wait").all();
  try {
    db.exec(`CREATE TABLE state_rows(collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT);
      CREATE TABLE pipeline_controller_work(row_key TEXT)`);
    install();
    const insert = db.query("INSERT INTO state_rows VALUES ('pipelines', ?, 1, 1, ?)");
    insert.run("reported", JSON.stringify({ state: "running", cursor: { stageId: "build" },
      runs: [{ stageId: "build", attempts: [{ state: "running", conversationId: "worker", report: { seq: 1 } }] }] }));
    insert.run("malformed", "{");
    db.exec("UPDATE pipeline_report_wait SET due_at=777");
    for (const name of ["pipeline_report_due", "pipeline_report_conversation"]) {
      db.exec(`DROP INDEX ${name}`);
      install();
      expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)).toEqual({ name });
      expect(waits()).toEqual([{ row_key: "reported", due_at: 777 }]);
    }
    db.exec("DROP TRIGGER pipeline_report_update");
    install();
    expect(waits()).toEqual([{ row_key: "reported", due_at: 777 }]);
    db.exec("UPDATE state_rows SET value_json=json_set(value_json,'$.runs[0].attempts[0].verdict',json_object('status','pass')) WHERE row_key='reported'");
    expect(waits()).toEqual([]);
  } finally { db.close(); }
});

test("settled lanes leave the next due pass to a live wait and return only for fresh work", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retirement-schedule-"));
  const filename = path.join(dir, "state.sqlite");
  const now = 1_800_000_000_000;
  const createdAt = "2026-12-18T00:00:00.000Z";
  const lanes = Array.from({ length: 300 }, (_, i) => ({
    id: `done-${i}`, createdAt, state: i % 2 ? "closed" : "completed", terminalReap: { settledAt: createdAt },
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: `launch-${i}`, verdict: { status: "pass" } }] }],
  }));
  const options = { collection: "pipelines", schemaVersion: 1, busyMessage: "busy", key: (row: ProvisioningLane) => row.id,
    decode: (raw: unknown) => raw as ProvisioningLane, clone: (row: ProvisioningLane) => structuredClone(row) };
  try {
    initializeStateCollections(filename, [{ ...options, migrationId: "retirements", loadRecords: () =>
      [...lanes, { id: "waiting", createdAt, state: "running", runs: [] }] }]);
    const store = new SqliteStateCollection<ProvisioningLane>(filename, options);
    const db = new Database(filename);
    try {
      const queued = () => db.query("SELECT row_key FROM pipeline_tick_work ORDER BY row_key").all();
      expect(queued()).toHaveLength(301);
      db.exec("UPDATE pipeline_tick_work SET dirty=0,due_at=1");
      db.query("UPDATE pipeline_tick_work SET due_at=? WHERE row_key='waiting'").run(now);
      expect(store.pipelineTickWork(now, [], 4).some(row => row.row_key === "waiting")).toBe(false);
      const attempt = "$.runs[0].attempts[0]";
      db.transaction(() => {
        for (const [i, lane] of lanes.entries()) checkpointLaunches(db, lane.id, [{ launchId: `launch-${i}`, retired: true }]);
      })();
      // Reproduce the next pass after earlier acknowledgements. A stale
      // terminal row would otherwise be dirty and yield a place to due work.
      db.exec("UPDATE pipeline_tick_work SET dirty=0,due_at=1 WHERE row_key!='waiting'");
      const pass = store.pipelineTickWork(now, [], 4);
      expect(pass.map(row => row.row_key)).toEqual(["waiting"]);
      await store.acknowledgePipelineTick(pass[0]!, -1, now + 30_000);
      expect(db.query("SELECT due_at FROM pipeline_tick_work WHERE row_key='waiting'").get()).toEqual({ due_at: now + 30_000 });
      const update = (expr: string) => db.exec(`UPDATE state_rows SET value_json=${expr} WHERE collection='pipelines' AND row_key='done-0'`);
      update("json_set(value_json,'$.pendingReviewFlowCleanup',json_array('flow'))");
      expect(queued()).toEqual([{ row_key: "done-0" }, { row_key: "waiting" }]);
      update("json_remove(value_json,'$.pendingReviewFlowCleanup')");
      expect(queued()).toEqual([{ row_key: "waiting" }]);
      const version = store.pipelineControllerVersion("done-0");
      update(`json_set(value_json,'${attempt}.launchId','replacement')`);
      const pending = [{ row_key: "done-0" }, { row_key: "waiting" }];
      expect(queued()).toEqual(pending);
      await store.checkpointPipelineLaunches("done-0", version, [{ launchId: "replacement", retired: true }]);
      expect(queued()).toEqual(pending);
      update(`json_insert(value_json,'$.runs[0].attempts[#]',json_object('n',2,'launchId','another','state','passed'))`);
      const current = store.pipelineControllerVersion("done-0");
      await store.checkpointPipelineLaunches("done-0", current, [{ launchId: "replacement", retired: true }]);
      expect(queued()).toEqual(pending);
      await store.checkpointPipelineLaunches("done-0", current, [{ launchId: "another", retired: true }]);
      expect(queued()).toEqual([{ row_key: "waiting" }]);
      update("json_set(value_json,'$.state','running')");
      update("json_set(value_json,'$.state','completed')");
      expect(queued()).toEqual(pending);
      expect(db.query("SELECT 1 FROM pipeline_report_wait WHERE row_key='done-0'").get()).toBeNull();
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("opening a version two controller rebuilds both projections and replaces old triggers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retirement-upgrade-"));
  const filename = path.join(dir, "state.sqlite");
  const open = () => initializeStateCollections(filename, [{ collection: "pipelines", schemaVersion: 1,
    migrationId: "upgrade", key: (row: { id: string }) => row.id, loadRecords: () => [{
      id: "done", state: "completed", terminalReap: { settledAt: "2026-12-18T00:00:00.000Z" },
      runs: [{ stageId: "stage", attempts: [{ n: 1, state: "passed", launchId: null }] }],
    }, { id: "owing", state: "completed", merge: { state: "queued" }, terminalReap: { settledAt: "2026-12-18T00:00:00.000Z" }, runs: [] },
    { id: "live", state: "running", runs: [] }] }]);
  try {
    open();
    const db = new Database(filename);
    try {
      db.exec(`UPDATE pipeline_controller_work_meta SET version=2;
        DELETE FROM pipeline_tick_work WHERE row_key='owing';
        UPDATE pipeline_tick_work SET dirty=0,due_at=500 WHERE row_key='live';
        INSERT INTO pipeline_controller_work VALUES ('stage-git-retirement','done',0);
        INSERT INTO pipeline_tick_work VALUES ('done',0,1,0,1,0,0);
        DROP TRIGGER pipeline_tick_update;
        CREATE TRIGGER pipeline_tick_update AFTER UPDATE ON state_rows BEGIN SELECT 1; END`);
      open();
      // The upgrade changes membership only. A lane that stays keeps its place.
      expect(db.query("SELECT row_key,dirty,due_at FROM pipeline_tick_work ORDER BY row_key").all())
        .toEqual([{ row_key: "live", dirty: 0, due_at: 500 }, { row_key: "owing", dirty: 1, due_at: 0 }]);
      const work = () => db.query("SELECT row_key FROM pipeline_tick_work WHERE row_key='done'").all();
      expect(db.query("SELECT kind FROM pipeline_controller_work WHERE row_key='done'").all()).toEqual([]);
      db.exec("UPDATE state_rows SET value_json=json_set(value_json,'$.runs[0].attempts[0].launchId','stage') WHERE collection='pipelines' AND row_key='done'");
      expect(work()).toEqual([{ row_key: "done" }]);
      expect(db.query("SELECT kind FROM pipeline_controller_work WHERE row_key='done'").all()).toEqual([{ kind: "stage-git-retirement" }]);
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("upgrading the report-only schedule backfills current turns and retains matching report deadlines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-upgrade-"));
  const filename = path.join(dir, "state.sqlite");
  const lane = (id: string, report?: { seq: number }) => ({ id, state: "running", cursor: { stageId: "build" },
    runs: [{ stageId: "build", attempts: [{ state: "running", conversationId: id, report }] }] });
  const open = () => initializeStateCollections(filename, [{ collection: "pipelines", schemaVersion: 1, migrationId: "upgrade",
    key: (row: { id: string }) => row.id, loadRecords: () => [lane("reported", { seq: 1 }), lane("waiting")] }]);
  try {
    open();
    const db = new Database(filename);
    try {
      db.exec(`DROP TRIGGER pipeline_report_insert;
        DROP TRIGGER pipeline_report_update;
        DROP TABLE pipeline_report_wait;
        CREATE TABLE pipeline_report_wait(row_key TEXT PRIMARY KEY,conversation TEXT NOT NULL,report_seq INTEGER NOT NULL,due_at INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX pipeline_report_conversation ON pipeline_report_wait(conversation);
        CREATE INDEX pipeline_report_due ON pipeline_report_wait(due_at,row_key);
        INSERT INTO pipeline_report_wait VALUES('reported','reported',1,777)`);
      for (const event of ["insert", "update"]) db.exec(`CREATE TRIGGER pipeline_report_${event} AFTER ${event} ON state_rows
        WHEN json_type(NEW.value_json,'$.runs[0].attempts[0].report.seq')='integer' BEGIN
          INSERT OR REPLACE INTO pipeline_report_wait VALUES(NEW.row_key,NEW.row_key,1,0);
        END`);
      open();
      expect(db.query("SELECT due_at FROM pipeline_report_wait WHERE row_key='reported'").get()).toEqual({ due_at: 777 });
      db.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
        VALUES('pipelines','next',?,3,3,1)`).run(JSON.stringify(lane("next")));
      for (const key of ["waiting", "next"]) {
        await wakePipelineReport(filename, key);
        expect(selectPipelineTickWork(db, 100, [], 4)[0]).toMatchObject({ priority: "report", row_key: key });
        db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.state','completed') WHERE row_key=?").run(key);
      }
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
