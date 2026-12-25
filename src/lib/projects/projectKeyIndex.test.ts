import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveFlows } from "@/lib/flows/store";
import { savePipelines } from "@/lib/pipelines/store";
import { saveTasks } from "@/lib/tasks/store";
import { projectKeyIndexSnapshot } from "./projectKeyIndex";

const cacheKey = "__llvProjectKeyDatabase";
const cacheOwner = globalThis as typeof globalThis & Record<string, unknown>;
let root: string | undefined;
let previousState: string | undefined;

afterEach(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  previousState = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
  delete cacheOwner[cacheKey];
});

test("hot revisions reuse archived membership until the archive revision advances", () => {
  previousState = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-key-index-"));
  process.env.LLV_STATE_DIR = root;
  delete cacheOwner[cacheKey];
  saveTasks([]);
  savePipelines([]);

  const filename = path.join(root, "state.sqlite");
  const db = new Database(filename);
  try {
    db.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
      VALUES ('pipelines_archive','archive-lane','{"project":"archive-project-a"}',0,1,0)`).run();
    db.query("UPDATE state_collections SET revision=revision+1 WHERE collection='pipelines_archive'").run();
    expect(projectKeyIndexSnapshot().has("archive-project-a")).toBe(true);

    // Deliberately change stored membership without advancing its own revision.
    // A task write invalidates hot keys and must leave the archive cache alone.
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='archive-lane'")
      .run('{"project":"archive-project-b"}');
    saveTasks([{ id: "hot-task", project: "hot-project", text: "Hot task", status: "inbox", placement: "unplaced",
      assignments: [], createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z" }]);
    const afterHotWrite = projectKeyIndexSnapshot();
    expect(afterHotWrite.has("hot-project")).toBe(true);
    expect(afterHotWrite.has("archive-project-a")).toBe(true);
    expect(afterHotWrite.has("archive-project-b")).toBe(false);

    db.query("UPDATE state_collections SET revision=revision+1 WHERE collection='pipelines_archive'").run();
    const afterArchiveWrite = projectKeyIndexSnapshot();
    expect(afterArchiveWrite.has("archive-project-a")).toBe(false);
    expect(afterArchiveWrite.has("archive-project-b")).toBe(true);
  } finally { db.close(); }
});

test("a pipeline save re-reads pipeline rows and leaves the other collections alone", () => {
  previousState = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-key-index-"));
  process.env.LLV_STATE_DIR = root;
  delete cacheOwner[cacheKey];
  saveFlows([]);
  savePipelines([]);
  const db = new Database(path.join(root, "state.sqlite"));
  const add = (collection: string, project: string) => db.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
    VALUES (?,?,?,0,1,0)`).run(collection, project, JSON.stringify({ project }));
  const advance = (collection: string) => db.query("UPDATE state_collections SET revision=revision+1 WHERE collection=?").run(collection);
  try {
    projectKeyIndexSnapshot();
    // A flow whose collection revision has not moved shows whether flows were read.
    add("flows", "flow-project");
    add("pipelines", "pipeline-project");
    advance("pipelines");
    const afterPipelineSave = projectKeyIndexSnapshot();
    expect(afterPipelineSave.has("pipeline-project")).toBe(true);
    expect(afterPipelineSave.has("flow-project")).toBe(false);
    advance("flows");
    expect(projectKeyIndexSnapshot().has("flow-project")).toBe(true);
  } finally { db.close(); }
});

test("one peer membership edit visits one row and removes only the last member", async () => {
  previousState = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-delta-"));
  process.env.LLV_STATE_DIR = root;
  delete cacheOwner[cacheKey];
  saveTasks([]);
  const filename = path.join(root, "state.sqlite");
  const { initializeStateCollections, readStateProjectKeys } = await import("@/lib/state/sqliteStateStore");
  initializeStateCollections(filename, [{ collection: "tasks", schemaVersion: 1, migrationId: "peer-tasks",
    key: () => "unused", loadRecords: () => [] }]);
  const db = new Database(filename);
  try {
    const add = db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES ('tasks',?,?,?,1,0)");
    for (let i = 0; i < 500; i++) add.run(String(i), JSON.stringify({ project: i === 0 ? "" : "registered" }), i);
    const check = () => expect([...projectKeyIndexSnapshot()].sort()).toEqual(readStateProjectKeys(filename).sort());
    check();
    const cache = cacheOwner[cacheKey] as { collections: Map<string, { rows: Map<string, string> }> };
    const rows = cache.collections.get("tasks")!.rows;
    let visits = 0;
    rows.get = key => { visits++; return Map.prototype.get.call(rows, key); };
    for (const [i, project] of ["registered", "moved", "", "last", null].entries()) {
      if (project === null) db.run("DELETE FROM state_rows WHERE collection='tasks' AND row_key='1'");
      else db.run("UPDATE state_rows SET value_json=? WHERE collection='tasks' AND row_key='1'", [JSON.stringify({ project, i })]);
      db.run("UPDATE state_collections SET revision=revision+1 WHERE collection='tasks'");
      db.run("INSERT INTO state_changes SELECT collection,revision,'1',? FROM state_collections WHERE collection='tasks'",
        [project === null ? "delete" : "upsert"]);
      check();
      expect(visits).toBe(i + 1);
      expect(cache.collections.get("tasks")!.rows).toBe(rows);
    }
  } finally { db.close(); }
});
