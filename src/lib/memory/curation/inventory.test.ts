import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { drainRoleHistory } from "../roleHistoryDrain";
import { ROLE_HISTORY_COLLECTION } from "../roleHistoryRows";
import { curatorScopeViews, projectScope, roleMemoryCollection, roleScope } from "../roleStore";
import type { RoleMemoryRule, RoleMemoryScopeRow, RuleView, ScopeHistoryEntry } from "../roleTypes";
import { readCuration } from "./read";
import { claimPass } from "./store";

const PROJECT = "inventory-fixture", OTHER = "inventory-other";
const NOW = Date.parse("2026-10-20T12:00:00Z");
const at = (minutes = 0) => new Date(NOW + minutes * 60_000).toISOString();
let dir: string, previous: string | undefined;
beforeEach(() => {
  resetProjectAliasesForTests();
  previous = process.env.LLV_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-curation-inventory-"));
  process.env.LLV_STATE_DIR = dir;
});
afterEach(async () => {
  await stopWorktreeSweepWorker();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
  resetProjectAliasesForTests();
});
const rule = (id: string, scope: string, extra: Partial<RoleMemoryRule> = {}): RoleMemoryRule => ({ kind: "rule", id, scope,
  rule: `Inspect the requested scope before changing ${id}.`, why: "An earlier change used the wrong scope.", state: "active", hints: [],
  source: { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
  createdAt: at(), changedAt: at(), ...extra });
const agent = (revision: number, minutes: number, edit: Partial<ScopeHistoryEntry>): ScopeHistoryEntry => ({ revision, at: at(minutes), by: "agent", added: [], merged: [], archived: [], ...edit });
const curator = (revision: number, minutes: number, edit: Partial<ScopeHistoryEntry> = {}): ScopeHistoryEntry => ({ revision, at: at(minutes), by: "curator", pass: "curate_old", before: [], added: [], merged: [], archived: [],
  prior: [{ id: "r_prior", version: null, fields: { ...rule("r_prior", "machine"), note: "n".repeat(20_000) } as never }], ...edit });
function seed(scope: string, rules: RoleMemoryRule[], history: ScopeHistoryEntry[]) {
  roleMemoryCollection(true)!.patchSync(() => ({ records: [...rules, { kind: "scope", scope, revision: history.length, history,
    active: rules.filter(row => row.state === "active" && !row.versionOf).map(row => row.id) } satisfies RoleMemoryScopeRow] }));
}
const correction = { operatorCorrection: true as const };
const archived = { state: "archived" as const, reason: "budget" as const };
/** Corrections whose waiting depends on what the scope's history says. */
function corrections(scope: string, name: string) {
  const id = (kind: string) => `r_${name}_${kind}`;
  const reviewed = { ...correction, curatedAt: at(10), changedAt: at(10), correctionAt: at(5) };
  seed(scope, [
    rule(id("plain"), scope), rule(id("unread"), scope, correction),
    rule(id("settled"), scope, reviewed), rule(id("rewritten"), scope, reviewed), rule(id("renewed"), scope, { ...reviewed, correctionAt: at(20) }),
    rule(id("kept"), scope, { ...reviewed, ...archived, changedAt: at(30) }), rule(id("merged_into"), scope, { ...reviewed, ...archived, changedAt: at(30) }),
    rule(id("deleted"), scope, { ...correction, state: "archived", reason: "deleted" }), rule(id("version"), scope, { ...correction, state: "archived", reason: "rewritten", versionOf: id("rewritten") }),
    rule(id("from"), scope, { state: "merged", reason: "duplicate", mergedInto: id("merged_into") }),
  ], [
    agent(1, 1, { added: [id("settled"), id("rewritten"), id("renewed"), id("kept"), id("merged_into")] }),
    curator(2, 10, { before: [id("settled"), id("rewritten"), id("renewed"), id("kept"), id("merged_into")] }),
    agent(3, 12, { rewritten: [{ id: id("rewritten"), version: id("version") }] }),
    agent(4, 13, { merged: [{ from: id("from"), into: id("merged_into"), operatorCorrection: true }] }),
    curator(5, 14, { before: [id("plain")], revertedAt: at(15), undoSkipped: [] }),
    agent(6, 16, { added: [id("plain")] }),
  ]);
}
const waits = (row: RuleView) => row.operatorCorrection === true && row.awaitingCuration === true && (row.state === "active" || row.reason === "budget");

test.each([false, true])("the bounded list equals the whole-history view (history in its own rows: %s)", async drained => {
  const scopes = [roleScope(PROJECT, "builder"), roleScope(PROJECT, "ui-fix"), projectScope(PROJECT), "machine", "role:*:builder"];
  scopes.forEach((scope, index) => index === 1 ? seed(scope, [rule("r_quiet", scope, { curatedAt: at(1) })], [agent(1, 1, { added: ["r_quiet"] })]) : corrections(scope, `s${index}`));
  corrections(projectScope(OTHER), "other");
  if (drained) {
    await drainRoleHistory({ minEntries: 1, graceMs: 0, newestBackupAt: () => Date.now() });
    expect(roleMemoryCollection()!.get(`s:${scopes[0]}`)).toMatchObject({ history: [], historyRows: { count: 6 } });
  }
  const pass = claimPass({ project: PROJECT, repoDir: dir, now: NOW })!;
  const list = await readCuration(pass, undefined, undefined, NOW);
  const views = await curatorScopeViews(PROJECT, null, NOW);
  expect(views.map(view => view.scope).toSorted()).toEqual(expect.arrayContaining(scopes.toSorted()));
  for (const view of views) expect(list.scopes.find(row => row.scope === view.scope)).toMatchObject({ revision: view.revision, chars: view.chars,
    active: view.active.length, left: view.left.length, corrections: [...view.active, ...view.left].filter(waits).length });
  // unread, rewritten after its review, renewed, and the archive an agent merged into.
  expect(list.scopes.find(row => row.scope === scopes[0])).toMatchObject({ corrections: 4, active: 5, left: 4 });
  expect(list.scopes.slice(0, 4).every(row => row.corrections > 0)).toBe(true);
  expect(list.reviewScopes).toHaveLength(4);
  expect(list.reviewScopes).not.toContain(scopes[1]!);
});

test("the list reads no undo payload and no history where nothing depends on it", async () => {
  const scope = roleScope(PROJECT, "builder"), quiet = projectScope(PROJECT);
  corrections(scope, "a");
  seed(quiet, [rule("r_quiet", quiet)], [agent(1, 1, { added: ["r_quiet"] })]);
  await drainRoleHistory({ minEntries: 1, graceMs: 0, newestBackupAt: () => Date.now() });
  // The claim reads the history's change stamps; only the list is on trial.
  const pass = claimPass({ project: PROJECT, repoDir: dir, now: NOW })!;
  const db = new Database(path.join(dir, "state.sqlite"));
  // A payload this read must not open is made unreadable on purpose, and so
  // is the whole history of the scope that asks nothing of it.
  expect(db.run("UPDATE state_rows SET value_json='unreadable' WHERE collection=? AND row_key >= 'u:' AND row_key < 'u;'", [ROLE_HISTORY_COLLECTION]).changes).toBe(2);
  const token = (roleMemoryCollection()!.get(`s:${quiet}`) as RoleMemoryScopeRow).historyRows!.token;
  expect(db.run("UPDATE state_rows SET value_json='unreadable' WHERE collection=? AND row_key LIKE ?", [ROLE_HISTORY_COLLECTION, `h:${token}:%`]).changes).toBe(1);
  db.close();
  const list = await readCuration(pass, undefined, undefined, NOW);
  expect(list.scopes.find(row => row.scope === scope)).toMatchObject({ corrections: 4 });
  expect(list.scopes.find(row => row.scope === quiet)).toMatchObject({ corrections: 0, active: 1 });
});

test("rules left under a former project key count in the scope that holds them now", async () => {
  const former = projectScope("inventory-former"), scope = projectScope(PROJECT);
  seed(former, [rule("r_moved", former, { ...correction, ...archived })], [agent(1, 1, { added: ["r_moved"] })]);
  expect(persistProjectAliases([{ source: "inventory-former", target: PROJECT, displayName: PROJECT }])).toBe(true);
  seed(scope, [rule("r_here", scope)], [agent(1, 1, { added: ["r_here"] })]);
  const list = await readCuration(claimPass({ project: PROJECT, repoDir: dir, now: NOW })!, undefined, undefined, NOW);
  expect(list.scopes.find(row => row.scope === scope)).toMatchObject({ left: 1, corrections: 1, active: 1 });
});
