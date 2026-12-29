import { expect, spyOn, test } from "bun:test";
import { Database, type Statement } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initializeStateCollections, readPipelineRowsForTask, readPipelineRowsForTasks, visitSeatAgendaRows } from "./sqliteStateStore";

type Lane = { id: string; taskIds: string[] };
const LANES = 120;

function fixture(name: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const filename = path.join(root, "state.sqlite");
  initializeStateCollections(filename, ["pipelines", "pipelines_archive"].map(collection => ({ collection, schemaVersion: 1,
    migrationId: "one", key: (row: Lane) => row.id,
    loadRecords: (): Lane[] => Array.from({ length: LANES }, (_, i) => ({ id: `${collection}-${i}`, taskIds: [`task-${i}`] })) })));
  return { root, filename, db: new Database(filename) };
}
const ids = (rows: unknown[] | null) => (rows as Lane[] | null)?.map(row => row.id) ?? null;

/** Rows SQLite handed back to the reader while `work` ran. */
function rowsRead<T>(work: () => T, payloadOnly = false): { value: T; rows: number } {
  let rows = 0;
  const real = Database.prototype.query, wrapped = new WeakSet<object>();
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    const statement = real.call(this, sql) as Statement;
    if (!wrapped.has(statement) && (!payloadOnly || /SELECT value_json FROM state_rows/.test(sql))) {
      wrapped.add(statement);
      const all = statement.all.bind(statement), get = statement.get.bind(statement);
      statement.all = ((...args: never[]) => { const found = all(...args); if (counting) rows += found.length; return found; }) as typeof statement.all;
      statement.get = ((...args: never[]) => { const found = get(...args); if (counting && found) rows++; return found; }) as typeof statement.get;
    }
    return statement;
  } as never);
  let counting = true;
  try { const value = work(); return { value, rows }; }
  finally { counting = false; spy.mockRestore(); }
}

test("a lane write refreshes task membership from the written lanes only", () => {
  const { root, filename, db } = fixture("task-membership-refresh");
  try {
    expect(ids(readPipelineRowsForTask(filename, "task-3"))).toEqual(["pipelines-3", "pipelines_archive-3"]);
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key='pipelines-7'")
      .run(JSON.stringify({ id: "pipelines-7", taskIds: ["task-7", "task-3"] }));
    const refreshed = rowsRead(() => readPipelineRowsForTask(filename, "task-3"));
    expect(ids(refreshed.value)).toEqual(["pipelines-3", "pipelines-7", "pipelines_archive-3"]);
    // Both collections hold 240 lanes; one was written and three are answered.
    expect(refreshed.rows).toBeLessThan(40);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("membership follows removals, archive moves, new lanes and malformed rows", () => {
  const { root, filename, db } = fixture("task-membership-follow");
  try {
    expect(ids(readPipelineRowsForTask(filename, "task-5"))).toEqual(["pipelines-5", "pipelines_archive-5"]);
    // A lane leaves the task.
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='pipelines_archive-5'")
      .run(JSON.stringify({ id: "pipelines_archive-5", taskIds: [] }));
    expect(ids(readPipelineRowsForTask(filename, "task-5"))).toEqual(["pipelines-5"]);
    // An active lane is archived: deleted from one collection, stored in the other.
    const order = db.query<{ next: number }, []>("SELECT MAX(row_order)+1 AS next FROM state_rows WHERE collection='pipelines_archive'").get()!.next;
    const moved = db.query<{ value_json: string; row_revision: number; controller_active: number }, []>(
      "SELECT value_json,row_revision,controller_active FROM state_rows WHERE collection='pipelines' AND row_key='pipelines-5'").get()!;
    db.transaction(() => {
      db.query("DELETE FROM state_rows WHERE collection='pipelines' AND row_key='pipelines-5'").run();
      db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES('pipelines_archive','pipelines-5',?,?,?,0)")
        .run(moved.value_json, order, moved.row_revision);
    })();
    expect(ids(readPipelineRowsForTask(filename, "task-5"))).toEqual(["pipelines-5"]);
    expect(readPipelineRowsForTask(filename, "task-5")).toHaveLength(1);
    // A deleted lane no longer answers.
    db.query("DELETE FROM state_rows WHERE collection='pipelines_archive' AND row_key='pipelines-5'").run();
    expect(ids(readPipelineRowsForTask(filename, "task-5"))).toEqual([]);
    // A row that stops being JSON holds no membership; the others keep theirs.
    db.query("UPDATE state_rows SET value_json='{broken' WHERE collection='pipelines' AND row_key='pipelines-9'").run();
    expect(ids(readPipelineRowsForTask(filename, "task-9"))).toEqual(["pipelines_archive-9"]);
    expect(ids(readPipelineRowsForTask(filename, "task-10"))).toEqual(["pipelines-10", "pipelines_archive-10"]);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("losing the evidence index returns to the complete read", () => {
  const { root, filename, db } = fixture("task-membership-untracked");
  try {
    expect(ids(readPipelineRowsForTask(filename, "task-1"))).toEqual(["pipelines-1", "pipelines_archive-1"]);
    db.exec("DROP TRIGGER pipeline_evidence_update");
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key='pipelines-2'")
      .run(JSON.stringify({ id: "pipelines-2", taskIds: ["task-1"] }));
    expect(ids(readPipelineRowsForTask(filename, "task-1"))).toEqual(["pipelines-1", "pipelines-2", "pipelines_archive-1"]);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

/** Whether `work` answered by scanning stored lanes for one task, which is how
 * an installation above the cache bound is served. */
function scansLanes<T>(work: () => T): { value: T; scanned: boolean } {
  let scanned = false;
  const real = Database.prototype.query;
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("json_each(") && sql.includes("WHERE type = 'text' AND value = ?")) scanned = true;
    return real.call(this, sql);
  } as never);
  try { const value = work(); return { value, scanned }; }
  finally { spy.mockRestore(); }
}

test("lanes added past the cache bound are served the way a complete read serves them", () => {
  const { root, filename, db } = fixture("task-membership-bound");
  try {
    expect(scansLanes(() => ids(readPipelineRowsForTask(filename, "task-4")))).toEqual({ value: ["pipelines-4", "pipelines_archive-4"], scanned: false });
    const insert = db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES('pipelines_archive',?,?,?,1,0)");
    db.transaction(() => {
      for (let index = 0; index < 19_800; index++) insert.run(`bulk-${index}`, JSON.stringify({ id: `bulk-${index}`, taskIds: [] }), 1_000 + index);
    })();
    // 20 040 lanes are stored now; the complete read keeps none above 20 000.
    expect(scansLanes(() => ids(readPipelineRowsForTask(filename, "task-4")))).toEqual({ value: ["pipelines-4", "pipelines_archive-4"], scanned: true });
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key='pipelines-6'")
      .run(JSON.stringify({ id: "pipelines-6", taskIds: ["task-4"] }));
    expect(scansLanes(() => ids(readPipelineRowsForTask(filename, "task-4")))).toEqual({ value: ["pipelines-4", "pipelines-6", "pipelines_archive-4"], scanned: true });
    // Back under the bound the kept membership answers again.
    db.query("DELETE FROM state_rows WHERE collection='pipelines_archive' AND row_key LIKE 'bulk-1%'").run();
    expect(scansLanes(() => ids(readPipelineRowsForTask(filename, "task-4")))).toEqual({ value: ["pipelines-4", "pipelines-6", "pipelines_archive-4"], scanned: false });
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a collection revision that moved backwards discards the kept membership", () => {
  const { root, filename, db } = fixture("task-membership-rewound");
  try {
    db.query("UPDATE state_collections SET revision=5 WHERE collection IN ('pipelines','pipelines_archive')").run();
    expect(ids(readPipelineRowsForTask(filename, "task-8"))).toEqual(["pipelines-8", "pipelines_archive-8"]);
    // Other content under the same file identity: a lane differs, the evidence
    // rows do not name it, the clock is ahead and a collection revision is behind.
    db.transaction(() => {
      db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key='pipelines-2'")
        .run(JSON.stringify({ id: "pipelines-2", taskIds: ["task-8"] }));
      db.query("DELETE FROM pipeline_evidence_rows WHERE collection='pipelines' AND row_key='pipelines-2'").run();
      db.query("UPDATE state_collections SET revision=4 WHERE collection='pipelines'").run();
    })();
    expect(ids(readPipelineRowsForTask(filename, "task-8"))).toEqual(["pipelines-2", "pipelines-8", "pipelines_archive-8"]);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("batched seat membership reads seek the same rows above the legacy cache limit", () => {
  const { root, filename, db } = fixture("seat-membership-index");
  const real = Database.prototype.query;
  let selection = "";
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("CROSS JOIN pipeline_task_membership")) selection = sql;
    return real.call(this, sql);
  } as never);
  try {
    const requested = ["task-3", "task-4", "task-missing", "task-3"];
    const referenced = ["pipelines_archive-3", "pipelines_archive-6"];
    const answer = ["pipelines-3", "pipelines-4", "pipelines_archive-3", "pipelines_archive-4", "pipelines_archive-6"];
    const insert = db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES('pipelines_archive',?,?,?,1,0)");
    for (const [from, to] of [[0, 19_800], [19_800, 39_800]] as const) {
      db.transaction(() => {
        for (let index = from; index < to; index++) insert.run(`history-${index}`, JSON.stringify({ id: `history-${index}`, taskIds: ["unrelated"] }), 1_000 + index);
      })();
      expect(ids(readPipelineRowsForTasks(filename, requested, referenced))).toEqual(answer);
      expect(ids(readPipelineRowsForTasks(filename, requested, referenced))).toEqual(answer);
      const plan = db.query<{ detail: string }, [string, string]>(`EXPLAIN QUERY PLAN ${selection}`).all(JSON.stringify(requested), JSON.stringify(referenced)).map(row => row.detail);
      expect(plan).toContainEqual(expect.stringContaining("SEARCH m USING COVERING INDEX pipeline_task_membership_lookup (task_id=?)"));
      expect(plan.filter(step => step.startsWith("SEARCH r"))).toHaveLength(2);
      const agenda: unknown[] = [];
      visitSeatAgendaRows(filename, requested, referenced, (_, read) => { agenda.push(read()); });
      expect(ids(agenda)).toEqual(answer);
      const steps = db.query<{ detail: string }, [string, string]>(`EXPLAIN QUERY PLAN ${selection}`)
        .all(JSON.stringify(requested), JSON.stringify(referenced)).map(row => row.detail);
      // The membership UNION may order keys. No sorter follows the payload lookup.
      const lookup = steps.findLastIndex(step => step.startsWith("SEARCH r USING"));
      expect(lookup).toBeGreaterThanOrEqual(0);
      expect(steps.slice(lookup).filter(step => step.includes("TEMP B-TREE"))).toEqual([]);
    }
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='pipelines_archive-4'")
      .run(JSON.stringify({ id: "pipelines_archive-4", taskIds: "task-4" }));
    expect(ids(readPipelineRowsForTasks(filename, requested, referenced))).toEqual(answer.filter(id => id !== "pipelines_archive-4"));
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='pipelines_archive-4'")
      .run(JSON.stringify({ id: "pipelines_archive-4", taskIds: ["task-4", "task-4"] }));
    expect(ids(readPipelineRowsForTasks(filename, requested, referenced))).toEqual(answer);
  } finally { spy.mockRestore(); db.close(); fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("seat agenda versions pin membership and payload through peer writes and disable reuse on schema loss", () => {
  const { root, filename, db } = fixture("agenda-versions");
  const cached = new Map<string, Lane>();
  const select = (during?: () => void) => {
    const rows: unknown[] = [];
    let reads = 0;
    visitSeatAgendaRows(filename, ["task-4", "task-4"], ["pipelines-4"], (version, read) => {
      if (!rows.length) during?.();
      let row = version && cached.get(version);
      if (!row) {
        row = read() as Lane;
        reads++;
        if (version) cached.set(version, row);
      }
      rows.push(row);
    });
    return { rows, reads };
  };
  try {
    const pair = readPipelineRowsForTasks(filename, ["task-4"]);
    const rewrite = (id: string) => db.run("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='pipelines_archive-4'",
      [JSON.stringify({ id, taskIds: ["task-4"] })]);
    expect(select(() => rewrite("changed"))).toEqual({ rows: pair, reads: 2 });
    const updated = readPipelineRowsForTasks(filename, ["task-4"]);
    expect(select()).toEqual({ rows: updated, reads: 1 });
    expect(select()).toEqual({ rows: updated, reads: 0 });
    expect(() => select(() => { throw new Error("interrupted"); })).toThrow("interrupted");
    db.run("DROP TRIGGER pipeline_evidence_update");
    expect(select()).toEqual({ rows: updated, reads: 2 });
    rewrite("changed-again");
    expect(select()).toEqual({ rows: readPipelineRowsForTasks(filename, ["task-4"]), reads: 2 });
    db.run("DELETE FROM state_rows WHERE row_key='pipelines_archive-4'");
    expect(select()).toEqual({ rows: pair.slice(0, 1), reads: 1 });
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the second agenda skips lane payloads with shipped Builder stages and attempts", async () => {
  const { buildPipeline, loadSeatAgendaPipelines } = await import("../pipelines/store");
  const { pipelineRoleLookup, resolvePipelineRole } = await import("../pipelines/roles");
  const previous = process.env.LLV_STATE_DIR;
  const { root, db } = fixture("agenda-builder");
  process.env.LLV_STATE_DIR = root;
  try {
    const role = { roleId: "builder" as const };
    const effectiveRole = resolvePipelineRole({ role }, "run", pipelineRoleLookup).role!;
    const now = "2026-10-25T13:00:00Z";
    const lane = buildPipeline({ id: "builder-lane", task: "Earlier work", taskIds: ["linked"], project: "fixture",
      repoDir: "/fixture/repo", spec: "s".repeat(150_000), srcPath: null, srcConversationId: null, now,
      stages: [{ id: "build", kind: "run", role, effectiveRole, next: null, prompt: "Build the fixture" }] });
    lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole, launchId: null, conversationId: null,
      sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: now, completedAt: now,
      input: null, activatedBy: null, output: "result".repeat(5000), verdict: { status: "pass" }, error: null });
    db.run("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES('pipelines_archive',?,?,500,1,0)",
      [lane.id, JSON.stringify(lane)]);
    const read = () => rowsRead(() => loadSeatAgendaPipelines(["linked"], []), true);
    const first = read();
    expect(first.rows).toBe(1);
    expect(first.value.map(item => item.id)).toEqual([lane.id]);
    expect(read()).toEqual({ value: first.value, rows: 0 });
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
