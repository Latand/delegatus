import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveFlows } from "@/lib/flows/store";
import { savePipelines } from "@/lib/pipelines/store";
import { saveTasks } from "@/lib/tasks/store";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/storedRecord";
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
