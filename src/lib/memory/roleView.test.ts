import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { effectiveCurationSetting, readSeatTickSettings, writeSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { projectProfileView, projectView, projectViewAsync, roleMemoryCollection } from "./roleStore";
import { otherProjectRoleRules, roleViewVersion } from "./roleViewSource";
import { curationCollection, claimPass, curationStatus, curationView, patchPass, readPass } from "./curation/store";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { readCuration } from "./curation/read";
import { performanceSites, performanceSpans } from "@/lib/performanceSpans";
import { viewerLoopMonitor } from "@/lib/viewerLoopMonitor";
import type { RoleMemoryRow, RoleMemoryRule, RoleMemoryScopeRow } from "./roleTypes";
import { profileInputs, profileView } from "./profile";
import type { ProfileRow } from "./profileTypes";
import { chooseSource } from "./fixtures/source";

const NOW = Date.parse("2026-10-12T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const PROJECT = "view-fixture";
const SCOPE = `role:${PROJECT}:builder`;
let directory: string, previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "role-view-"));
  process.env.LLV_STATE_DIR = directory;
  resetProjectAliasesForTests();
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  resetProjectAliasesForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});
function rule(id = "r_0000000000000001", scope = SCOPE, extra: Partial<RoleMemoryRule> = {}): RoleMemoryRule {
  return { kind: "rule", id, scope, rule: "Read the current revision before editing stored guidance.", why: "A stale revision loses a concurrent edit.", state: "active", hints: [],
    source: { project: PROJECT, pipelineId: "view-task", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "view-conversation" },
    createdAt: AT, changedAt: AT, ...extra };
}
function seed(rows: RoleMemoryRow[] = [rule()]) {
  const memory = roleMemoryCollection(true)!;
  memory.boundedPatch(rows.length * 2 + 4, tx => {
    const byScope = new Map<string, RoleMemoryRule[]>();
    for (const row of rows) {
      tx.put(row);
      if (row.kind === "rule") { const list = byScope.get(row.scope) ?? []; list.push(row); byScope.set(row.scope, list); }
    }
    for (const [scope, rules] of byScope) tx.put({ kind: "scope", scope, revision: 1, active: rules.filter(r => r.state === "active" && !r.versionOf).map(r => r.id), history: [] });
  });
  return memory;
}
function scope(): RoleMemoryScopeRow {
  const row = roleMemoryCollection()!.get(`s:${SCOPE}`);
  if (row?.kind !== "scope") throw Error("missing fixture scope");
  return row;
}
function measuredView() {
  const memory = roleMemoryCollection()!;
  const get = memory.get.bind(memory), range = memory.keyRange.bind(memory);
  let decoded = 0;
  const a = spyOn(memory, "get").mockImplementation(key => { const row = get(key); if (row) decoded++; return row; });
  const b = spyOn(memory, "keyRange").mockImplementation((...args) => { const rows = range(...args); decoded += rows.length; return rows; });
  const snapshot = spyOn(memory, "snapshot");
  try { const value = projectView(PROJECT, NOW); expect(snapshot).not.toHaveBeenCalled(); return { decoded, value }; }
  finally { a.mockRestore(); b.mockRestore(); snapshot.mockRestore(); }
}

test("one scope-history walk derives the same pass counts as individual reads, including duplicate receipts", async () => {
  const memory = seed([rule(), rule("r_0000000000000002", `project:${PROJECT}`)]);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const p = claimPass({ project: PROJECT, repoDir: null, now: NOW + i * 86_400_000 })!;
    ids.push(p.id); patchPass(p.id, { state: "succeeded", endedAt: AT });
  }
  const counts = { calls: 1, changed: 2, rewritten: 1, merged: 0, moved: 1, split: 0, archived: 0, restored: 0 };
  memory.boundedPatch(4, tx => {
    for (const name of [SCOPE, `project:${PROJECT}`]) {
      const row = tx.get(`s:${name}`) as RoleMemoryScopeRow;
      tx.put({ ...row, history: ids.flatMap((pass, index) => [
        { revision: index + 1, at: AT, by: "curator" as const, pass, counts: name === SCOPE ? counts : { ...counts, calls: 9 }, added: [], merged: [], archived: [] },
        { revision: index + 2, at: new Date(NOW + 1).toISOString(), by: "curator" as const, pass, counts: name === SCOPE ? counts : { ...counts, calls: 9 }, added: [], merged: [], archived: [], revertedAt: AT },
      ]) });
    }
  });
  const view = curationView(PROJECT, NOW);
  expect(view.passes.map(p => p.id)).toEqual(ids.toReversed());
  for (const pass of view.passes) expect(pass.counts).toEqual(readPass(pass.id)!.counts);
  expect(view.passes[0].counts).toEqual({ ...counts, calls: 2, changed: 4, rewritten: 2, moved: 2 });
  expect(projectView(PROJECT, NOW).curation?.passes.map(pass => pass.counts)).toEqual(view.passes.map(pass => pass.counts));
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  expect((await projectViewAsync(PROJECT, NOW)).curation?.passes.map(pass => pass.counts)).toEqual(view.passes.map(pass => pass.counts));
});

test("project view decoding is flat across tenfold retained passes and unrelated rules", () => {
  const memory = seed();
  const addPasses = (start: number, end: number) => {
    for (let i = start; i < end; i++) {
      const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW + i * 86_400_000 })!;
      patchPass(pass.id, { state: "succeeded", endedAt: AT });
    }
    // Invalidate the status summary in both samples, independently of pass count.
    memory.boundedPatch(2, tx => { const row = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow; tx.put({ ...row, revision: row.revision + 1 }); });
  };
  addPasses(0, 5);
  const first = measuredView();
  addPasses(5, 50);
  const retained = measuredView();
  expect(retained.value.curation?.passes).toHaveLength(50);
  expect(retained.decoded).toBe(first.decoded);
  for (const count of [10, 100]) {
    memory.boundedPatch(count + 1, tx => { for (let i = 0; i < count; i++) tx.put(rule(`unrelated-${i}`, "role:elsewhere:reviewer")); });
    const changed = measuredView();
    expect(changed.decoded).toBeLessThanOrEqual(first.decoded);
    expect(changed.value).toEqual(retained.value);
  }
}, 30_000);

test("curation compares additions, merge targets and rewrites against the latest effective curator revision", () => {
  const ids = Array.from({ length: 4 }, (_, n) => "r_" + String(n + 1).padStart(16, "0"));
  const memory = seed(ids.map(id => rule(id, SCOPE, { curatedAt: AT })));
  memory.boundedPatch(2, tx => {
    const held = tx.get("s:" + SCOPE) as RoleMemoryScopeRow;
    const base = { at: AT, added: [], merged: [], archived: [] };
    tx.put({ ...held, history: [
      { ...base, by: "agent", revision: 9, added: [ids[0]!] },
      { ...base, by: "curator", revision: 7 },
      { ...base, by: "agent", revision: 8, merged: [{ from: ids[3]!, into: ids[1]! }], rewritten: [{ id: ids[2]!, version: "prior" }] },
      { ...base, by: "agent", revision: 2, added: [ids[0]!, ids[3]!] },
      { ...base, by: "curator", revision: 12, revertedAt: AT },
    ] });
  });
  const rules = projectView(PROJECT, NOW).scopes.find(row => row.scope === SCOPE)!.active;
  expect(rules.map(row => row.awaitingCuration)).toEqual([true, true, true, false]);
});

test("memo hits decode nothing, preserve time fields and refuse mutation of shared nested data", () => {
  seed();
  const first = measuredView();
  expect(first.value.scopes[0].active[0].fresh).toBe(true);
  expect(measuredView().decoded).toBe(0);
  expect(projectView(PROJECT, NOW + 1).curation?.nextAt).toBe(new Date(NOW + 1).toISOString());
  expect(first.value.curation?.nextAt).toBe(AT);
  expect(() => first.value.scopes[0].active.push(first.value.scopes[0].active[0])).toThrow();
  expect(projectView(PROJECT, NOW + 86_400_000).scopes[0].active[0].fresh).toBe(false);
  expect(projectView(PROJECT, NOW - 1).scopes[0].active[0].fresh).toBe(true);
});

test("the production view reader yields while projecting retained scope history", async () => {
  const memory = seed([rule(undefined, SCOPE, { curatedAt: AT })]);
  const largePrior = "previous rule payload ".repeat(500);
  memory.boundedPatch(2, tx => {
    const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...held, curatedAt: AT, history: Array.from({ length: 32 }, (_, index) => ({
      revision: index + 1, at: AT, by: "operator" as const, added: [], merged: [], archived: [], before: [largePrior],
    })) });
  });
  const expected = projectView(PROJECT, NOW);
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  let yielded = false;
  const priorSpans = Math.max(0, ...performanceSpans.snapshot().records.map(record => record.sequence));
  const nextTurn = new Promise<void>(resolve => setImmediate(() => { yielded = true; resolve(); }));
  const result = await projectViewAsync(PROJECT, NOW);
  await nextTurn;
  expect(yielded).toBe(true);
  expect(result).toEqual(expected);
  expect(performanceSpans.snapshot().records.some(record => record.sequence > priorSpans && performanceSites[record.site] === "memory.project-view" && record.kind === "sync" && !record.failed)).toBe(true);
  expect(result.scopes[0].revision).toBe(1);
  expect(result.scopes[0].active[0].awaitingCuration).toBe(false);
});

test("a refused cooperative refresh cannot publish a curation summary for its stale scope snapshot", async () => {
  const memory = seed();
  memory.boundedPatch(2, tx => {
    const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...held, history: Array.from({ length: 32 }, (_, index) => ({
      revision: index + 1, at: AT, by: "operator" as const, added: [], merged: [], archived: [],
    })) });
  });
  const lesson = rule("committed-during-yield");
  const write = new Promise<void>(resolve => setImmediate(() => {
    memory.boundedPatch(3, tx => {
      const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
      tx.put(lesson);
      tx.put({ ...held, revision: held.revision + 1, active: [...held.active, lesson.id], history: [...held.history,
        { revision: held.revision + 1, at: new Date(NOW + 1).toISOString(), by: "agent", added: [lesson.id], merged: [], archived: [] }] });
    });
    resolve();
  }));
  const pending = projectViewAsync(PROJECT, NOW + 2);
  await expect(pending).rejects.toBeInstanceOf(StateSnapshotChangedError);
  await write;
  const next = await projectViewAsync(PROJECT, NOW + 2);
  expect(next.scopes.flatMap(item => item.active).map(item => item.id)).toContain(lesson.id);
  expect(next.curation).toMatchObject({ newLessons: 1 });
  const status = curationStatus(PROJECT, NOW + 2);
  expect(status).toMatchObject({ active: true, due: true, newLessons: 1 });
});

test("an unrelated project's commit during a cooperative view preserves the requested view", async () => {
  const memory = seed();
  memory.boundedPatch(2, tx => {
    const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...held, history: Array.from({ length: 32 }, (_, index) => ({
      revision: index + 1, at: AT, by: "operator" as const, added: [], merged: [], archived: [],
    })) });
  });
  const expected = projectView(PROJECT, NOW);
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  const write = new Promise<void>(resolve => setImmediate(() => {
    memory.boundedPatch(1, tx => tx.put({ kind: "scope", scope: "role:independent-project:reviewer",
      revision: 1, active: [], history: [] }));
    resolve();
  }));
  const pending = projectViewAsync(PROJECT, NOW);
  await expect(pending).resolves.toEqual(expected);
  await write;
});

test("settings, kill switch and project succession invalidate warmed answers", () => {
  seed(); projectView(PROJECT, NOW);
  writeSeatTickSettings(PROJECT, { ...readSeatTickSettings(PROJECT), curation: { enabled: false, intervalHours: 6, updatedAt: AT,
    setBy: { kind: "unidentified", conversationId: null, project: null, seatEpoch: null } } });
  expect(effectiveCurationSetting(readSeatTickSettings(PROJECT)).enabled).toBe(false);
  expect(projectView(PROJECT, NOW).curation?.nextAt).toBeNull();
  const previous = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    expect(projectView(PROJECT, NOW)).toMatchObject({ enabled: false });
    expect(projectView(PROJECT, NOW).pausedBy).toBeUndefined();
    /* The kill switch outranks the Settings row: the window keeps naming the override. */
    chooseSource("engines");
    expect(projectView(PROJECT, NOW).pausedBy).toBeUndefined();
  } finally { if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous; }
  /* The engines position pauses the rules through the Settings row, and a warmed view follows each move. */
  expect(projectView(PROJECT, NOW)).toMatchObject({ enabled: false, pausedBy: "memorySource" });
  chooseSource("active");
  expect(projectView(PROJECT, NOW).enabled).toBe(true);
  expect(projectView(PROJECT, NOW).pausedBy).toBeUndefined();
  chooseSource("unchosen");
  expect(projectView(PROJECT, NOW).pausedBy).toBeUndefined();
  persistProjectAliases([{ source: PROJECT, target: "view-renamed", displayName: "Renamed fixture" }]);
  const moved = projectView(PROJECT, NOW);
  expect(moved.project).toBe("view-renamed");
  expect(moved.scopes[0].scope).toBe("role:view-renamed:builder");
  expect(moved.scopes[0].active[0].id).toBe(rule().id);
});

test("scope reads select other projects of the same role and reject foreign scopes and stale cursors", async () => {
  seed([rule(), rule("peer", "role:elsewhere:builder"), rule("cross", "role:*:builder"), rule("reviewer", "role:elsewhere:reviewer")]);
  const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW })!;
  expect(otherProjectRoleRules(SCOPE).map(r => r.id)).toEqual(["peer"]);
  expect(otherProjectRoleRules(`role:${PROJECT}:build%`)).toEqual([]);
  const snapshot = spyOn(roleMemoryCollection()!, "snapshot");
  try {
    const overview = await readCuration(pass, undefined, undefined, NOW);
    if (!overview.scopes) throw Error("missing overview");
    expect(overview.scopes.find(s => s.scope === SCOPE)?.active).toBe(1);
    const read = await readCuration(pass, SCOPE, undefined, NOW);
    if (!("rules" in read)) throw Error("missing scope page");
    // The first page ends with the review window; other projects' rules follow the cursor.
    expect(read.rules.map(r => r.kind)).toEqual(["active"]);
    expect(read.reviewComplete).toBe(true);
    const later = await readCuration(pass, SCOPE, read.cursor!, NOW);
    if (!("rules" in later)) throw Error("missing comparison page");
    expect(later.rules.map(r => [r.kind, r.id])).toEqual([["other-project", "peer"]]);
    expect(later.cursor).toBeNull();
    expect(snapshot).not.toHaveBeenCalled();
    await expect(readCuration(pass, "role:foreign:builder", undefined, NOW)).rejects.toMatchObject({ code: "CURATE_SCOPE" });
    await expect(readCuration(pass, SCOPE, Buffer.from(JSON.stringify({ scope: SCOPE, revision: scope().revision - 1, offset: 0 })).toString("base64url"), NOW)).rejects.toMatchObject({ code: "CURATE_STALE" });
    const outdated = { ...JSON.parse(Buffer.from(read.cursor!, "base64url").toString()), revision: scope().revision - 1 };
    await expect(readCuration(pass, SCOPE, Buffer.from(JSON.stringify(outdated)).toString("base64url"), NOW)).rejects.toMatchObject({ code: "CURATE_STALE" });
  } finally { snapshot.mockRestore(); }
});

async function child(script: string) {
  const proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code) throw Error(`fixture child failed (${code}): ${stderr}`);
  return stdout.trim();
}
test("peer commits invalidate the memo and a restarted real reader derives the same answer", async () => {
  seed(); projectView(PROJECT, NOW); projectProfileView(PROJECT, NOW);
  await child(`const {roleMemoryCollection}=await import('./src/lib/memory/roleStore');const c=roleMemoryCollection();c.boundedPatch(2,tx=>{const r=tx.get('r:r_0000000000000001');tx.put({...r,rule:'Recheck the persisted revision after another writer commits.',changedAt:'2026-10-12T12:01:00.000Z'});});`);
  expect(projectProfileView(PROJECT, NOW).scopes[0].active[0].changedAt).toBe("2026-10-12T12:01:00.000Z");
  const fresh = projectView(PROJECT, NOW);
  expect(fresh.scopes[0].active[0].rule).toBe("Recheck the persisted revision after another writer commits.");
  const restarted = await child(`const {projectView}=await import('./src/lib/memory/roleStore');console.log(JSON.stringify(projectView('${PROJECT}',${NOW})));`);
  expect(JSON.parse(restarted)).toEqual(fresh);
}, 30_000);

test("the shared memo evicts the oldest project at its entry bound", () => {
  seed(); projectView(PROJECT, NOW);
  for (let i = 0; i < 16; i++) projectView(`empty-${i}`, NOW);
  expect(measuredView().decoded).toBeGreaterThan(0);
  expect(measuredView().decoded).toBe(0);
});

test("the shared memo also evicts by bytes below its entry bound", () => {
  seed([rule(), rule("large-shared", "machine", { rule: "Fixture text. ".repeat(80_000) })]);
  projectView(PROJECT, NOW);
  for (let i = 0; i < 9; i++) projectView(`byte-fixture-${i}`, NOW);
  expect(measuredView().decoded).toBeGreaterThan(0);
  expect(measuredView().decoded).toBe(0);
});

test("a failed refresh never serves or memoizes the previous revision", () => {
  const memory = seed(); projectView(PROJECT, NOW);
  memory.boundedPatch(2, tx => { const row = tx.get(`r:${rule().id}`) as RoleMemoryRule; tx.put({ ...row, rule: "Read the committed row again after a refused refresh." }); });
  const refused = spyOn(memory, "get").mockImplementation(() => { throw Error("fixture read refused"); });
  try { expect(() => projectView(PROJECT, NOW)).toThrow("fixture read refused"); }
  finally { refused.mockRestore(); }
  expect(performanceSpans.snapshot().records.some(record => performanceSites[record.site] === "memory.project-view" && record.failed)).toBe(true);
  expect(projectView(PROJECT, NOW).scopes[0].active[0].rule).toBe("Read the committed row again after a refused refresh.");
});

test("the real view carries its loop operation and synchronous span", () => {
  seed();
  const operations = spyOn(viewerLoopMonitor, "run");
  try {
    projectView(PROJECT, NOW);
    expect(operations.mock.calls.some(([name]) => name === "role-memory.view")).toBe(true);
    expect(performanceSpans.snapshot().records.some(record => performanceSites[record.site] === "memory.project-view" && record.kind === "sync" && !record.failed)).toBe(true);
  } finally { operations.mockRestore(); }
});

test("independently loaded server modules reuse the same immutable memo", async () => {
  seed();
  const first = projectView(PROJECT, NOW);
  const duplicate = await import(new URL("./roleStore.ts?view-bundle", import.meta.url).href) as typeof import("./roleStore");
  expect(duplicate.projectView(PROJECT, NOW).scopes).toBe(first.scopes);
  const source = await import(new URL("./roleViewSource.ts?view-reader", import.meta.url).href) as typeof import("./roleViewSource");
  expect(source.roleViewVersion()).toBe(roleViewVersion());
  await child(`const {roleMemoryCollection}=await import('./src/lib/memory/roleStore');roleMemoryCollection().boundedPatch(2,tx=>{const r=tx.get('r:r_0000000000000001');tx.put({...r,rule:'Recheck guidance after a commit from a separate process.'});});`);
  expect(source.roleViewVersion()).toBe(roleViewVersion());
  expect(duplicate.projectView(PROJECT, NOW).scopes[0].active[0].rule).toBe("Recheck guidance after a commit from a separate process.");
});

test("split task lineage reads a foreign ancestor's scope history after project succession", async () => {
  const oldScope = "role:old-foreign:builder";
  const memory = seed([
    rule(undefined, SCOPE, { splitFrom: "ancestor", splitAt: new Date(NOW + 5).toISOString() }),
    rule("ancestor", oldScope),
    rule("merged-parent", oldScope, { state: "merged", mergedInto: "ancestor", changedAt: new Date(NOW + 10).toISOString() }),
    { kind: "request", pipelineId: "foreign-task", stageId: "build", attempt: 1, project: "old-foreign", roleId: "builder", conversationId: "foreign-lineage", at: new Date(NOW + 2).toISOString(), ruleIds: ["merged-parent"], none: null },
  ]);
  memory.boundedPatch(2, tx => {
    const row = tx.get(`s:${oldScope}`) as RoleMemoryScopeRow;
    tx.put({ ...row, history: [
      { revision: 1, at: new Date(NOW + 1).toISOString(), by: "curator", added: [], merged: [{ from: "merged-parent", into: "ancestor" }], archived: [] },
      { revision: 2, at: new Date(NOW + 3).toISOString(), by: "agent", added: ["foreign-lesson"], merged: [], archived: [] },
    ] });
  });
  persistProjectAliases([{ source: "old-foreign", target: "new-foreign", displayName: "Foreign fixture" }]);
  const view = projectView(PROJECT, NOW + 4);
  expect(view.scopes[0].active[0].tasks).toBe(1);
  expect(view.curation?.newLessons).toBe(0);
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  expect((await projectViewAsync(PROJECT, NOW + 4)).curation?.newLessons).toBe(0);
});

test("project-view curation follows canonical curation scope ordering for conflicting receipts", async () => {
  const memory = seed([rule(), rule("project-rule", `project:${PROJECT}`)]);
  const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW })!;
  patchPass(pass.id, { state: "succeeded", endedAt: AT });
  const projectCounts = { ...pass.counts, calls: 9 };
  const roleCounts = { ...pass.counts, calls: 1 };
  memory.boundedPatch(4, tx => {
    const role = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    const project = tx.get(`s:project:${PROJECT}`) as RoleMemoryScopeRow;
    tx.put({ ...role, history: [
      { revision: 1, at: AT, by: "curator", pass: pass.id, counts: roleCounts, added: [], merged: [], archived: [] },
      { revision: 2, at: new Date(NOW + 1).toISOString(), by: "curator", pass: pass.id, counts: roleCounts, added: [], merged: [], archived: [], revertedAt: AT },
    ] });
    tx.put({ ...project, history: [
      { revision: 1, at: AT, by: "curator", pass: pass.id, counts: projectCounts, added: [], merged: [], archived: [] },
      { revision: 2, at: new Date(NOW + 1).toISOString(), by: "curator", pass: pass.id, counts: projectCounts, added: [], merged: [], archived: [], revertedAt: AT },
    ] });
  });
  const expected = readPass(pass.id)!.counts;
  expect(expected.calls).toBe(2);
  expect(projectView(PROJECT, NOW).curation?.passes[0]?.counts).toEqual(expected);
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  expect((await projectViewAsync(PROJECT, NOW)).curation?.passes[0]?.counts).toEqual(expected);
});

test("reopening the shared reader cannot reuse a token from before a peer commit", async () => {
  seed(); projectView(PROJECT, NOW); projectProfileView(PROJECT, NOW);
  const primary = directory;
  const secondary = fs.mkdtempSync(path.join(os.tmpdir(), "role-view-peer-"));
  try {
    process.env.LLV_STATE_DIR = secondary;
    seed(); projectView(PROJECT, NOW); projectProfileView(PROJECT, NOW);
    await child(`process.env.LLV_STATE_DIR=${JSON.stringify(primary)};const {roleMemoryCollection}=await import('./src/lib/memory/roleStore');roleMemoryCollection().boundedPatch(2,tx=>{const r=tx.get('r:r_0000000000000001');tx.put({...r,rule:'Reopen the authoritative reader after switching its state root.',changedAt:'2026-10-12T12:02:00.000Z'});});`);
    process.env.LLV_STATE_DIR = primary;
    expect(projectProfileView(PROJECT, NOW).scopes[0].active[0].changedAt).toBe("2026-10-12T12:02:00.000Z");
    expect(projectView(PROJECT, NOW).scopes[0].active[0].rule).toBe("Reopen the authoritative reader after switching its state root.");
  } finally {
    process.env.LLV_STATE_DIR = primary;
    fs.rmSync(secondary, { recursive: true, force: true });
  }
});


test.each(["ancestor", "active"])("a newly inserted foreign %s invalidates a view that observed it absent", async relation => {
  const missing = "r_missing_dependency";
  const memory = seed([rule(undefined, SCOPE, relation === "ancestor" ? { versions: [missing] } : {})]);
  if (relation === "active") memory.boundedPatch(2, tx => {
    const row = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...row, active: [...row.active, missing] });
  });
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, budgetSweepCompletedAt: AT, decisionArchiveSweepCompletedAt: AT }));
  const get = memory.get.bind(memory);
  let inserted = false;
  const observed = spyOn(memory, "get").mockImplementation(key => {
    const value = get(key);
    if (key === `r:${missing}` && !inserted) {
      inserted = true;
      memory.boundedPatch(1, tx => tx.put(rule(missing, "role:elsewhere:builder", { state: "archived" })));
    }
    return value;
  });
  try {
    await expect(projectViewAsync(PROJECT, NOW)).rejects.toBeInstanceOf(StateSnapshotChangedError);
    expect(inserted).toBe(true);
  } finally { observed.mockRestore(); }
});


test("a cold profile basis matches the complete view without decoding scope histories, retired rules or task provenance", () => {
  const memory = seed([rule(), rule("r_0000000000000002", `project:${PROJECT}`),
    rule("r_0000000000000003", "machine"), rule("r_0000000000000004", SCOPE, { state: "archived", reason: "deleted" }),
    rule("r_0000000000000005", "role:elsewhere:builder")]);
  memory.boundedPatch(2, tx => {
    const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...held, history: Array.from({ length: 32 }, (_, i) => ({ revision: i + 1, at: AT, by: "operator" as const,
      added: [], merged: [], archived: [], before: ["retained history ".repeat(200)] })) });
  });
  const expected = profileView(projectView(PROJECT, NOW), "en", "sample", null);
  (globalThis as typeof globalThis & { __llvProjectViews?: Map<string, unknown> }).__llvProjectViews?.clear();
  const get = spyOn(memory, "get").mockImplementation(() => { throw Error("full rule/history decode"); });
  const snapshot = spyOn(memory, "snapshot").mockImplementation(() => { throw Error("collection snapshot"); });
  const range = spyOn(memory, "keyRange").mockImplementation(() => { throw Error("scope/history range decode"); });
  try {
    expect(profileView(projectProfileView(PROJECT, NOW), "en", "sample", null)).toEqual(expected);
    expect(get).not.toHaveBeenCalled(); expect(snapshot).not.toHaveBeenCalled(); expect(range).not.toHaveBeenCalled();
  } finally { get.mockRestore(); snapshot.mockRestore(); range.mockRestore(); }
});

test("profile basis preserves cached topic binding and stale changes after edits, removals and project succession", () => {
  const memory = seed([rule(), rule("r_0000000000000002", SCOPE), rule("r_0000000000000003", "machine")]);
  const initial = projectView(PROJECT, NOW);
  const row: ProfileRow = { project: PROJECT, locale: "en", model: "sample", promptVersion: 1,
    parts: profileInputs(initial).map(input => ({ scope: input.scope, model: "sample", promptVersion: 1, hash: input.hash, basis: input.basis,
      createdAt: AT, durationMs: 1, answer: { headline: "Saved guidance", text: "Read the existing guidance.", topics: [{ title: "Current rule", text: "A saved example.", rules: [1] }] } })) };
  const same = (project: string) => {
    const light = profileView(projectProfileView(project, NOW), "en", "sample", row);
    expect(light).toEqual(profileView(projectView(project, NOW), "en", "sample", row));
    /* A summary is written from the same rules, in the same order and words. */
    const written = (view: Parameters<typeof profileInputs>[0]) => profileInputs(view).map(({ rules: _rules, ...input }) => input);
    expect(written(projectProfileView(project, NOW))).toEqual(written(projectView(project, NOW)));
    return light;
  };
  expect(same(PROJECT).stale).toBe(false);
  memory.boundedPatch(4, tx => {
    const first = tx.get(`r:${rule().id}`) as RoleMemoryRule;
    tx.put({ ...first, rule: "Read the latest saved guidance.", changedAt: new Date(NOW + 1000).toISOString() });
    const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
    tx.put({ ...held, revision: held.revision + 1, active: [first.id] });
  });
  expect(same(PROJECT).changes).toEqual({ added: 0, rewritten: 1, removed: 1 });
  persistProjectAliases([{ source: PROJECT, target: "renamed-profile-fixture", displayName: "Renamed profile fixture" }]);
  expect(same(PROJECT).project).toBe("renamed-profile-fixture");
});


for (const mode of ["cold", "warm", "alias"] as const) test(`profile basis sees committed membership while a ${mode} retained history cursor is open`, async () => {
  const warmed = mode !== "cold";
  const otherProject = "profile-cursor-other", otherScope = `role:${otherProject}:builder`;
  const first = rule(), other = rule("r_0000000000000011", otherScope);
  const memory = seed([first, other]);
  const readingScope = warmed ? otherScope : SCOPE;
  memory.boundedPatch(2, tx => {
    const held = tx.get(`s:${readingScope}`) as RoleMemoryScopeRow;
    tx.put({ ...held, history: Array.from({ length: 128 }, (_, index) => ({ revision: index + 1, at: AT, by: "operator" as const, added: [], merged: [], archived: [] })) });
  });
  if (mode === "alias") persistProjectAliases([{ source: "profile-source-alias", target: PROJECT, displayName: "Profile fixture" }]);
  if (warmed) { projectView(PROJECT, NOW); projectProfileView(PROJECT, NOW); }
  const changed = new Date(NOW + 60000).toISOString(), newScope = `role:${PROJECT}:reviewer`;
  let cursorFinished = false;
  const read = new Promise<ReturnType<typeof projectProfileView>>((resolve, reject) => setImmediate(() => {
    try {
      expect(cursorFinished).toBe(false);
      memory.boundedPatch(6, tx => {
        const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow;
        tx.put({ ...first, changedAt: changed }); tx.put({ ...held, revision: held.revision + 1 });
        const sourceScope = mode === "alias" ? "role:profile-source-alias:reviewer" : newScope;
        const added = rule("r_0000000000000012", sourceScope);
        tx.put(added); tx.put({ kind: "scope", scope: sourceScope, revision: 1, active: [added.id], history: [] });
      });
      resolve(projectProfileView(PROJECT, NOW + 60000));
    } catch (error) { reject(error); }
  }));
  const cursor = projectViewAsync(warmed ? otherProject : PROJECT, NOW + 60000).then(() => null, error => error).finally(() => { cursorFinished = true; });
  const [answer] = await Promise.allSettled([read, cursor] as const);
  if (answer.status === "rejected") throw answer.reason;
  expect(answer.value.scopes.find(scope => scope.scope === SCOPE)?.active[0]?.changedAt).toBe(changed);
  expect(answer.value.scopes.find(scope => scope.scope === newScope)?.active.map(rule => rule.id)).toEqual(["r_0000000000000012"]);
});


test("profile basis reuse is immutable and a peer revision replaces it", () => {
  const memory = seed();
  const first = projectProfileView(PROJECT, NOW);
  expect(projectProfileView(PROJECT, NOW)).toBe(first);
  expect(() => first.scopes[0]!.active.push({ id: "unexpected", changedAt: AT, rule: "", why: "" })).toThrow();
  const changed = new Date(NOW + 1000).toISOString();
  memory.boundedPatch(2, tx => { tx.put({ ...rule(), changedAt: changed }); });
  const next = projectProfileView(PROJECT, NOW);
  expect(next).not.toBe(first);
  expect(next.scopes[0]!.active[0]!.changedAt).toBe(changed);
});
