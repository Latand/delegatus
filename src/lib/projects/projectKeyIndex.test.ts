import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveFlows } from "@/lib/flows/store";
import { savePipelines } from "@/lib/pipelines/store";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { MAX_STATE_ROW_PROJECTION, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/storedRecord";
import { namedProjectDirectory, resolveNamedProject } from "./nameResolution";
import { projectKeyIndexSnapshot, replaceProjectKeySource } from "./projectKeyIndex";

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

test("a peer's archive write refreshes only the rows it logged; moves and deletes drop the old project", () => {
  previousState = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-key-index-"));
  process.env.LLV_STATE_DIR = root;
  delete cacheOwner[cacheKey];
  saveTasks([]);
  savePipelines([]);

  const filename = path.join(root, "state.sqlite");
  // Another process's writer: the real collection class, outside every
  // in-memory project source of this process.
  const peer = new SqliteStateCollection<{ id: string; project: string }>(filename, { collection: "pipelines_archive",
    schemaVersion: PIPELINES_SCHEMA_VERSION,
    busyMessage: "busy", key: row => row.id,
    decode: value => value as { id: string; project: string }, clone: row => structuredClone(row) });
  peer.boundedPatch(2, tx => { tx.put({ id: "lane-a", project: "peer-project-a" }); tx.put({ id: "lane-b", project: "peer-project-b" }); });
  const first = projectKeyIndexSnapshot();
  expect(first.has("peer-project-a")).toBe(true);
  expect(first.has("peer-project-b")).toBe(true);

  const db = new Database(filename);
  try {
    // Unlogged: a refresh that read every row would see it.
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='lane-b'").run('{"id":"lane-b","project":"unlogged"}');
  } finally { db.close(); }
  peer.boundedPatch(2, tx => { tx.put({ id: "lane-a", project: "peer-project-moved" }); tx.put({ id: "lane-c", project: "peer-project-c" }); });
  const moved = projectKeyIndexSnapshot();
  expect(moved.has("peer-project-a")).toBe(false);
  expect(moved.has("peer-project-moved")).toBe(true);
  expect(moved.has("peer-project-c")).toBe(true);
  expect(moved.has("peer-project-b")).toBe(true);
  expect(moved.has("unlogged")).toBe(false);

  peer.boundedPatch(1, tx => tx.delete("lane-c"));
  const deleted = projectKeyIndexSnapshot();
  expect(deleted.has("peer-project-c")).toBe(false);
  expect(deleted.has("peer-project-moved")).toBe(true);
  peer.close();
});

function projectDatabase() {
  previousState = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-index-"));
  process.env.LLV_STATE_DIR = root;
  return path.join(root, "state.sqlite");
}

function projectionTables(filename: string) {
  const db = new Database(filename, { create: true });
  db.exec(`CREATE TABLE state_collections(collection TEXT PRIMARY KEY, revision INTEGER, change_floor INTEGER);
    CREATE TABLE state_changes(collection TEXT, revision INTEGER, row_key TEXT);
    CREATE TABLE state_rows(collection TEXT, row_key TEXT, value_json TEXT, row_order INTEGER DEFAULT 0, PRIMARY KEY(collection,row_key));`);
  return db;
}

test("a restore after stat cannot apply the replacement's delta to the old archive", () => {
  const filename = projectDatabase();
  for (const restored of [false, true]) {
    const db = projectionTables(restored ? filename + ".restore" : filename);
    try {
      db.query("INSERT INTO state_collections VALUES('pipelines_archive',?,0)").run(restored ? 2 : 1);
      db.query("INSERT INTO state_rows(collection,row_key,value_json) VALUES('pipelines_archive','a',?)")
        .run(JSON.stringify({ project: restored ? "restored" : "original" }));
      if (restored) db.exec(`INSERT INTO state_rows(collection,row_key,value_json) VALUES('pipelines_archive','b','{"project":"later"}');
        INSERT INTO state_changes VALUES('pipelines_archive',2,'b');`);
    } finally { db.close(); }
  }
  const lookup = () => {
    const keys = projectKeyIndexSnapshot();
    return ["original", "restored", "later"].filter(key => keys.has(key));
  };
  expect(lookup()).toEqual(["original"]);
  let swapped = false;
  const original = fs.statSync;
  const stat = spyOn(fs, "statSync").mockImplementation(new Proxy(original, {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      if (!swapped && args[0] === filename) {
        swapped = true;
        fs.renameSync(filename, filename + ".old");
        fs.renameSync(filename + ".restore", filename);
      }
      return result;
    },
  }));
  try {
    expect(lookup()).toEqual(["restored", "later"]);
    expect(swapped).toBe(true);
  } finally { stat.mockRestore(); }
  expect(lookup()).toEqual(["restored", "later"]);
});

test("an archive move during the overflow query preserves the sole lane of a project", () => {
  const peer = projectionTables(projectDatabase());
  const query = Database.prototype.query;
  let moved = false;
  try {
    peer.exec(`PRAGMA journal_mode=WAL;
      INSERT INTO state_collections VALUES('pipelines',1,0),('pipelines_archive',0,0);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${MAX_STATE_ROW_PROJECTION})
      INSERT INTO state_rows(collection,row_key,value_json) SELECT 'pipelines',i,'{"project":"other"}' FROM n;
      INSERT INTO state_rows(collection,row_key,value_json) VALUES('pipelines','moving','{"project":"sole-lane"}');`);
    const hook = spyOn(Database.prototype, "query").mockImplementation(new Proxy(query, {
      apply(target, receiver, args) {
        if (!moved && args[0].includes("SELECT DISTINCT") && args[0].includes("AS project")) {
          moved = true;
          peer.exec(`BEGIN IMMEDIATE;
            UPDATE state_rows SET collection='pipelines_archive' WHERE row_key='moving';
            INSERT INTO state_changes VALUES('pipelines',2,'moving'),('pipelines_archive',1,'moving');
            UPDATE state_collections SET revision=revision+1;
            COMMIT;`);
        }
        return Reflect.apply(target, receiver, args);
      },
    }));
    try {
      expect(projectKeyIndexSnapshot().has("sole-lane")).toBe(true);
      expect(moved).toBe(true);
    } finally { hook.mockRestore(); }
    expect(projectKeyIndexSnapshot().has("sole-lane")).toBe(true);
  } finally { peer.close(); }
}, 30_000);

test("a peer task move resolves the shared prefix without refreshing the local task list", () => {
  const file = path.join(path.dirname(projectDatabase()), "tasks.json");
  const prefix = "repo-00000001";
  const first = prefix + "1".repeat(24), second = prefix + "2".repeat(24);
  const legacy = `tasks:${path.join(path.dirname(file), "legacy", "tasks.json")}`;
  replaceProjectKeySource(legacy, ["independent-list"]);
  try {
    saveTasks([{ id: "moving", project: first, text: "Move", status: "inbox", placement: "unplaced",
      assignments: [], createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z" }], file);
    expect(loadTasks(file)[0]?.project).toBe(first);
    const resolve = () => resolveNamedProject(prefix, namedProjectDirectory({ includeActiveSeats: false }));
    expect(resolve()).toBe(first);
    const peer = Bun.spawnSync([process.execPath, "--no-install", "-e", `
      import { loadTasks, saveTasks } from "./src/lib/tasks/store";
      saveTasks([{ ...loadTasks()[0], project: ${JSON.stringify(second)} }]);
    `]);
    expect(peer.exitCode, peer.stderr.toString()).toBe(0);
    expect(resolve()).toBe(second);
    expect(projectKeyIndexSnapshot().has("independent-list")).toBe(true);
  } finally {
    replaceProjectKeySource(legacy, []);
    replaceProjectKeySource(`tasks:${file}`, []);
  }
}, 30_000);
