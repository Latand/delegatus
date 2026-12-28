import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { initializeStateCollections, readStateRowProjections, ROW_PROJECT_SQL,
  SqliteStateCollection, type StateRowProjection } from "./sqliteStateStore";

type Row = { id: string; tag?: string; project?: unknown };
const TAG = "json_extract(value_json, '$.tag')";

function fixture(rows: Row[], run: (filename: string, store: SqliteStateCollection<Row>) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-projections-"));
  const filename = path.join(root, "state.sqlite");
  try {
    initializeStateCollections(filename, [{ collection: "fixture", schemaVersion: 1,
      migrationId: "fixture", key: (row: Row) => row.id, loadRecords: () => rows }]);
    const store = new SqliteStateCollection<Row>(filename, { collection: "fixture", schemaVersion: 1, busyMessage: "busy",
      key: row => row.id, decode: value => value as Row, clone: row => structuredClone(row) });
    run(filename, store);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** Change a stored row without logging it or moving the revision: the
 * projection can only see it by reading that row again. */
function rewriteUnlogged(filename: string, key: string, value: Row, sql = "") {
  const db = new Database(filename);
  try {
    db.query("UPDATE state_rows SET value_json = ? WHERE collection = 'fixture' AND row_key = ?").run(JSON.stringify(value), key);
    if (sql) db.exec(sql);
  } finally { db.close(); }
}

function project(filename: string, prior?: StateRowProjection | null, extra: Partial<Parameters<typeof readStateRowProjections>[1][number]> = {}) {
  return readStateRowProjections(filename, [{ collection: "fixture", expression: TAG, prior, ...extra }])[0]!;
}

const entries = (projection: StateRowProjection | null) => projection?.rows ? Object.fromEntries([...projection.rows].sort()) : projection?.rows;

test("a refresh evaluates only the rows the change log names since the prior revision", () => fixture(
  [{ id: "a", tag: "x" }, { id: "b", tag: "y" }, { id: "c" }],
  (filename, store) => {
    const first = project(filename);
    expect(entries(first)).toEqual({ a: "x", b: "y" });
    // An unchanged revision hands back the prior projection itself.
    expect(project(filename, first)).toBe(first);

    rewriteUnlogged(filename, "b", { id: "b", tag: "unlogged" });
    store.boundedPatch(4, tx => { tx.put({ id: "a", tag: "z" }); tx.delete("c"); tx.put({ id: "d", tag: "w" }); tx.put({ id: "e" }); });
    const refreshed = project(filename, first);
    // b kept its prior value: the refresh read a, c, d and e only.
    expect(entries(refreshed)).toEqual({ a: "z", b: "y", d: "w" });
    expect(refreshed.revision).toBeGreaterThan(first.revision);

    store.boundedPatch(2, tx => { tx.delete("a"); tx.put({ id: "d" }); });
    expect(entries(project(filename, refreshed))).toEqual({ b: "y" });
    // A whole pass sees every stored value, including the unlogged one.
    expect(entries(project(filename))).toEqual({ b: "unlogged" });
  },
));

test("an import floor, a backwards revision and an unlogged move each read the collection whole", () => {
  const cases: [string, (filename: string, prior: StateRowProjection) => string][] = [
    ["change log no longer reaches the prior revision", () =>
      "UPDATE state_collections SET revision = revision + 1, change_floor = revision + 1 WHERE collection = 'fixture'"],
    ["revision moved without a logged row", () => "UPDATE state_collections SET revision = revision + 1 WHERE collection = 'fixture'"],
    ["revision went backwards", (_, prior) => `UPDATE state_collections SET revision = ${prior.revision - 1} WHERE collection = 'fixture'`],
  ];
  for (const [name, change] of cases) fixture([{ id: "a", tag: "x" }, { id: "b", tag: "y" }], (filename, store) => {
    store.boundedPatch(1, tx => tx.put({ id: "a", tag: "x2" }));
    const prior = project(filename);
    rewriteUnlogged(filename, "b", { id: "b", tag: "unlogged" }, change(filename, prior));
    expect(entries(project(filename, prior)), name).toEqual({ a: "x2", b: "unlogged" });
  });
});

test("key prefixes bound the selection on whole and incremental reads", () => fixture(
  [{ id: "q:1", tag: "request" }, { id: "r:1", tag: "rule" }, { id: "s:1", tag: "scope" }, { id: "q", tag: "bare prefix" }],
  (filename, store) => {
    const prefixes = ["q:", "r:"];
    const first = project(filename, null, { prefixes });
    expect(entries(first)).toEqual({ "q:1": "request", "r:1": "rule" });
    store.boundedPatch(3, tx => { tx.put({ id: "s:2", tag: "scope" }); tx.put({ id: "r:2", tag: "rule two" }); tx.put({ id: "q:", tag: "prefix itself" }); });
    expect(entries(project(filename, first, { prefixes }))).toEqual({ "q:1": "request", "r:1": "rule", "r:2": "rule two" });
  },
));

test("a selection above its row bound answers no rows, on a whole read and when a refresh grows past it", () => fixture(
  [{ id: "a", tag: "x" }, { id: "b" }],
  (filename, store) => {
    const bounded = project(filename, null, { maxRows: 1 });
    expect(entries(bounded)).toEqual({ a: "x" });
    store.boundedPatch(1, tx => tx.put({ id: "b", tag: "y" }));
    const grown = project(filename, bounded, { maxRows: 1 });
    expect(grown.rows).toBeNull();
    expect(grown.revision).toBeGreaterThan(bounded.revision);
    // A projection without rows cannot be carried forward: the next move reads whole.
    store.boundedPatch(1, tx => tx.delete("b"));
    expect(entries(project(filename, grown, { maxRows: 1 }))).toEqual({ a: "x" });
  },
));

test("an absent collection or database answers null", () => fixture([{ id: "a", tag: "x" }], filename => {
  expect(readStateRowProjections(filename, [{ collection: "missing", expression: TAG }])).toEqual([null]);
  expect(readStateRowProjections(path.join(path.dirname(filename), "absent.sqlite"), [{ collection: "fixture", expression: TAG }])).toEqual([null]);
}));

test("project membership keeps only text projects and refuses no malformed row", () => fixture(
  [{ id: "a", project: "repo-a" }, { id: "b", project: 7 }, { id: "c" }, { id: "d", project: "repo-a" }, { id: "e", project: "repo-e" }],
  filename => {
    rewriteUnlogged(filename, "c", { id: "c" });
    const db = new Database(filename);
    try { db.query("UPDATE state_rows SET value_json = 'not json' WHERE collection = 'fixture' AND row_key = 'c'").run(); }
    finally { db.close(); }
    const [projection] = readStateRowProjections(filename, [{ collection: "fixture", expression: ROW_PROJECT_SQL }]);
    expect(entries(projection!)).toEqual({ a: "repo-a", d: "repo-a", e: "repo-e" });
    const overflow = project(filename, null, { expression: ROW_PROJECT_SQL, maxRows: 2 });
    expect(overflow.overflowProjects).toEqual(new Set(["repo-a", "repo-e"]));
  },
));
