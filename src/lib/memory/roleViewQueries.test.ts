import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistProjectAliases } from "@/lib/projects/aliases";
import * as ownership from "@/lib/stateOwnership";
import { initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { prepareRoleSelection } from "./roleSelection";
import { roleMemoryCollection } from "./roleStore";
import { roleViewIndexes, roleViewQueries } from "./roleViewQueries";
import { otherProjectRoleRules, profileScopeKeys, projectViewRows, projectViewRowsCooperatively, roleProblemRowKeys, roleScopeKeys } from "./roleViewSource";

let dir: string, previous: string | undefined, db: Database;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  dir = process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "role-keys-"));
  roleMemoryCollection(true);
  db = new Database(path.join(dir, "state.sqlite"));
});
afterEach(() => {
  db.close();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("each key lookup searches by its filter, including after statistics are collected", () => {
  populate();
  const searches = {
    scopes: ["collection=? AND row_key>? AND row_key<?"],
    rules: ["role_view_scope (<expr>=?"],
    inventory: ["role_view_scope (<expr>=? AND <expr>=?"],
    parents: ["role_view_parent (<expr>=?"],
    requests: ["SEARCH p USING PRIMARY KEY (rule_id=?", "collection=? AND row_key=?"],
    active: ["role_view_active (<expr>=?"],
    problems: ["role_view_problem (row_key>? AND row_key<?)"],
  };
  for (const analyze of [false, true]) {
    if (analyze) db.exec("ANALYZE");
    for (const name of Object.keys(roleViewQueries) as (keyof typeof roleViewQueries)[]) {
      const sql = roleViewQueries[name];
      const plan = db.query<{ detail: string }, string[]>("EXPLAIN QUERY PLAN " + sql)
        .all(...(sql.includes("?") ? ["[]"] : [])).map(row => row.detail).join("\n");
      console.info(name, plan);
      expect(plan).not.toMatch(/SCAN (state_rows|p |s )/);
      for (const search of searches[name]) expect(plan).toContain(search);
    }
  }
});

function populate() {
  const put = db.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
    VALUES ('role_memory',?,?,?,1,0)`);
  let order = 0;
  const row = (key: string, value: object) => put.run(key, JSON.stringify(value), Math.floor(order++ / 2));
  db.transaction(() => {
    const scopes = ["machine", "project:a", "role:a:one", "role:*:one", "role:a:two", "role:b:one", "role:b:c:one", "role:old:one"];
    for (const scope of scopes) row("s:" + scope, { kind: "scope", scope, revision: 1, active: scope === "role:a:one" ? ["2"] : [], history: [] });
    for (let i = 255; i >= 0; i--) {
      const id = String(i);
      row("r:" + id, { kind: "rule", id, scope: scopes[i % scopes.length], rule: id, why: id,
        state: i % 7 ? "active" : "archived", ...(i % 7 ? {} : { reason: "deleted" }),
        ...(i % 11 ? {} : { versionOf: "2" }), ...(i % 13 ? {} : { mergedInto: "10" }),
        ...(i % 19 ? {} : { problem: null }) });
      row(`q:${id}:s:1`, { kind: "request", pipelineId: id, stageId: "s", attempt: 1, project: "b",
        ruleIds: i % 3 ? [id, id, "1"] : [], rewrote: String(i + 1), ...(i % 17 ? {} : { problem: {} }) });
    }
  })();
  db.exec(`UPDATE state_rows SET value_json=json_set(value_json,'$.scope','role:b:one') WHERE row_key='r:2';
    DELETE FROM state_rows WHERE row_key IN ('r:3','q:4:s:1')`);
}

// Replay the previous predicates through both public readers. Bind the id
// array once in the request query so both implementations accept the same call.
const original = (prefix: string, where = "1") => `SELECT row_key FROM state_rows WHERE collection='role_memory'
  AND row_key > '${prefix}:' AND row_key < '${prefix}:\uffff' AND (${where}) ORDER BY row_order,row_key`;
const scoped = "json_extract(value_json,'$.scope') IN (SELECT value FROM json_each(?))";
const current = "json_extract(value_json,'$.versionOf') IS NULL";
const reported = "json_type(value_json,'$.problem') IS NOT NULL";
const legacy = {
  scopes: original("s"),
  rules: original("r", scoped),
  inventory: original("r", scoped + " AND " + current),
  parents: original("r", current + " AND json_extract(value_json,'$.mergedInto') IN (SELECT value FROM json_each(?))"),
  requests: original("q", `json_extract(value_json,'$.rewrote') IN (SELECT value FROM json_each(?1)) OR
    EXISTS (SELECT 1 FROM json_each(value_json,'$.ruleIds') WHERE value IN (SELECT value FROM json_each(?1)))`),
  active: original("r", current + " AND json_extract(value_json,'$.state')='active' AND json_extract(value_json,'$.scope') LIKE 'role:%:' || ?"),
  problems: `SELECT * FROM (${original("q", reported)}) UNION ALL SELECT * FROM (${original("r", reported)})`,
};

test("ordered results match the previous predicates across moves, aliases, versions and duplicate links", async () => {
  expect(persistProjectAliases([{ source: "old", target: "a", displayName: "A" }])).toBe(true);
  populate();
  const read = async () => [
    roleScopeKeys(), profileScopeKeys(), roleProblemRowKeys(), otherProjectRoleRules("role:a:one"),
    projectViewRows("old"), await projectViewRowsCooperatively("old"),
    await projectViewRowsCooperatively("a", null), await projectViewRowsCooperatively("a", "role:a:one"),
  ];
  const indexed = { ...roleViewQueries };
  let expected: Awaited<ReturnType<typeof read>>;
  Object.assign(roleViewQueries, legacy);
  try { expected = await read(); }
  finally { Object.assign(roleViewQueries, indexed); }
  expect(await read()).toEqual(expected);
});

test("only the startup owner publishes missing indexes and a partial upgrade resumes", () => {
  const file = db.filename;
  for (const name of Object.keys(roleViewIndexes)) db.exec("DROP INDEX " + name);
  const installed = () => db.query("SELECT name FROM sqlite_master WHERE name GLOB 'role_view_*' ORDER BY name").all();
  const guard = spyOn(ownership, "assertStateStartupMutation").mockImplementation(() => { throw new Error("fenced"); });
  try { expect(() => initializeStateCollections(file, [])).toThrow("fenced"); }
  finally { guard.mockRestore(); }
  expect(installed()).toEqual([]);
  const originalExec = Database.prototype.exec;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("CREATE INDEX IF NOT EXISTS role_view_parent")) throw new Error("interrupted");
    return originalExec.call(this, sql);
  } as never);
  try { expect(() => initializeStateCollections(file, [])).toThrow("interrupted"); }
  finally { spy.mockRestore(); }
  expect(installed()).toEqual([{ name: "role_view_scope" }]);
  initializeStateCollections(file, []);
  expect(installed()).toHaveLength(4);
  const version = () => db.query("PRAGMA schema_version").get();
  const before = version();
  initializeStateCollections(file, []);
  expect(version()).toEqual(before);
});

test("only a missing selection collection opens a writer", async () => {
  const exec = spyOn(Database.prototype, "exec");
  try {
    await prepareRoleSelection();
    const writers = () => exec.mock.calls.filter(([sql]) => sql.includes("PRAGMA synchronous = FULL")).length;
    expect(writers()).toBeGreaterThan(0);
    exec.mockClear();
    await prepareRoleSelection();
    expect(writers()).toBe(0);
  } finally { exec.mockRestore(); }
});
