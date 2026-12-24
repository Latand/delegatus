import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgeSelectionPage, installPipelineControllerSchedule, selectPipelineHandoffWaits, selectPipelineTickWork, type PipelineTickWork } from "./pipelineControllerSchedule";
import { initializeStateCollections, SqliteStateCollection } from "./sqliteStateStore";

test.each([100, 50_000])("due selection seeks past the cursor without statistics with %i rows", size => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE state_rows (
      collection TEXT, row_key TEXT, row_order INTEGER, row_revision INTEGER, value_json TEXT
    );
    CREATE TABLE pipeline_controller_work (kind TEXT, row_key TEXT);`);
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
    CREATE TABLE pipeline_controller_work (kind TEXT, row_key TEXT);`);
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

/** A real store with an overdue backlog of finished lanes, which keep a
 * controller obligation until they are archived, beside provisioning lanes. */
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
    // The lane whose first stage already runs is due as a running lane.
    expect(first[2]).toMatchObject({ row_key: "p-started", priority: "running" });
    // The ordinary walk keeps the rest of the pass, so the backlog still moves.
    expect(first).toHaveLength(4);
    expect(first[3]!.row_key).toStartWith("done-");
    expect(first[3]!.priority).toBeUndefined();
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
      CREATE TABLE pipeline_controller_work(kind TEXT, row_key TEXT);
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
      CREATE TABLE pipeline_controller_work(kind TEXT, row_key TEXT);`);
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
    add("task", { finishesTaskIds: ["project"] });
    const page = (kind: Parameters<typeof forgeSelectionPage>[1], key = "") =>
      forgeSelectionPage(db, kind, 1, key).map(row => row.row_key);
    expect(page("admission")).toHaveLength(16);
    expect(page("admission", "closed-25")).toEqual(["draft", "hidden", "parent", "pending", "recovery"]);
    expect(page("queue")).toEqual(["hidden", "parent", "recovery"]);
    expect(page("recovery")).toEqual(["recovery"]);
    expect(page("finishes")).toEqual(["task"]);
    db.exec("UPDATE state_rows SET value_json='{}' WHERE row_key='hidden'");
    expect(page("queue")).toEqual(["parent", "recovery"]);
    const work = db.query("SELECT * FROM pipeline_tick_work ORDER BY row_key").all();
    const indexes = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='index'
      AND (name LIKE 'pipeline_forge_%' OR name='pipeline_tick_fair') ORDER BY name`).all();
    expect(indexes.length).toBe(6);
    for (const { name } of indexes) {
      db.exec(`DROP INDEX ${name}`);
      installPipelineControllerSchedule(db, process.env.TMPDIR!);
      expect(db.query("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)).toEqual({ name });
      expect(db.query("SELECT * FROM pipeline_tick_work ORDER BY row_key").all()).toEqual(work);
    }
  } finally { db.close(); }
});

test("a running lane whose check is due is served in the next pass behind an overdue backlog, from a reopened store", async () => {
  const base = 1_800_000_000_000;
  const lanes: ProvisioningLane[] = [1, 2].map(n => ({ id: `zz-running-${n}`, createdAt: "2026-12-18T00:00:01.000Z", state: "running", runs: [] }));
  const fixture = await provisioningBacklog(lanes, 300, base);
  try {
    const store = new SqliteStateCollection<ProvisioningLane>(fixture.filename, { collection: "pipelines", schemaVersion: 1,
      busyMessage: "busy", key: row => row.id, decode: raw => raw as ProvisioningLane, clone: row => structuredClone(row) });
    const served = new Map<string, number[]>(lanes.map(lane => [lane.id, []]));
    const backlog = new Set<string>();
    for (let now = base; now < base + 120_000; now += 1_000) {
      const pass = store.pipelineTickWork(now, [], 4);
      expect(pass.filter(row => row.priority === "running").length).toBeLessThanOrEqual(1);
      for (const work of pass) {
        const before = work.priority === "running" ? fixture.cursors() : null;
        await store.recordPipelineTickSelection(work, now);
        if (before) expect(fixture.cursors()).toEqual(before);
        served.get(work.row_key)?.push(now);
        if (work.row_key.startsWith("done-")) backlog.add(work.row_key);
        await store.acknowledgePipelineTick(work, -1, now + 30_000);
      }
    }
    for (const times of served.values()) {
      expect(times.length).toBeGreaterThan(0);
      expect(times[0]! - base).toBeLessThanOrEqual(1_000);
      // Due again thirty seconds later, and served then instead of after the whole walk.
      for (const [index, time] of times.slice(1).entries()) expect(time - times[index]!).toBeLessThanOrEqual(32_000);
    }
    expect(backlog.size).toBeGreaterThan(200);
  } finally { fixture.cleanup(); }
});

test("a running lane that never finishes its pass lets its running peers through", async () => {
  const base = 1_800_000_000_000;
  const lanes: ProvisioningLane[] = ["stuck", "peer-1", "peer-2"].map(id => ({ id, createdAt: "2026-12-18T00:00:01.000Z", state: "running", runs: [] }));
  const fixture = await provisioningBacklog(lanes, 20, base);
  try {
    const picks: string[] = [];
    for (let now = base; now < base + 4_000; now += 1_000) {
      const [work] = fixture.store.pipelineTickWork(now, [], 4);
      expect(work!.priority).toBe("running");
      picks.push(work!.row_key);
      await fixture.store.recordPipelineTickSelection(work!, now);
      if (work!.row_key !== "stuck") await fixture.store.acknowledgePipelineTick(work!, -1, now + 30_000);
    }
    expect(new Set(picks.slice(0, 3))).toEqual(new Set(["stuck", "peer-1", "peer-2"]));
    expect(picks[3]).toBe("stuck");
    expect(fixture.store.pipelineTickWork(base + 5_000, ["stuck"], 4).some(row => row.priority)).toBe(false);
  } finally { fixture.cleanup(); }
});
