import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { waitForStateLock } from "@/lib/state/lockWait";
import fs from "node:fs";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { rememberEdit, pendingEdits } from "../pendingWrites";
import os from "node:os";
import path from "node:path";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { projectScope, roleMemoryCollection, roleScope } from "../roleStore";
import { crossProjectRoleScope } from "../roleScopes";
import * as viewSource from "../roleViewSource";
import { CURATION_INTERVAL_MS, ROLE_MEMORY_BOUNDS, type RoleMemoryRule } from "../roleTypes";
import { settle } from "./admission";
import { applyCuration, type CurationApply } from "./apply";
import { launchState, passReason } from "./launchState";
import { acknowledgeTrouble, foldTroubles, judgePass } from "./outcome";
import { readCuration } from "./read";
import { acknowledgeCurationTrouble, claimPass, curationStatus, curationTroubleNotices, patchPass, readPass, recordApplyIntent, type CuratorPass } from "./store";

const PROJECT = "outcome-fixture", MINUTE = 60_000;
const NOW = Date.parse("2026-10-20T12:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.roleHere;
const BUILDER = roleScope(PROJECT, "builder"), OWN = projectScope(PROJECT);
let dir: string, previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-curation-outcome-"));
  process.env.LLV_STATE_DIR = dir;
});
afterEach(async () => {
  await stopWorktreeSweepWorker();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});
function rule(scope: string, id: string, extra: Partial<RoleMemoryRule> = {}) {
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put({ kind: "rule", id, scope, rule: `Inspect the requested scope before changing ${id}.`, why: "An earlier change used the wrong scope.", state: "active", hints: [],
      source: { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
      createdAt: iso(NOW), changedAt: iso(NOW), ...extra });
    const row = tx.get(`s:${scope}`), held = row?.kind === "scope" ? row : { kind: "scope" as const, scope, revision: 0, history: [], active: [] };
    tx.put({ ...held, revision: held.revision + 1, active: [...held.active, id] });
  });
  return id;
}
/** A pass whose agent exists, as production records it after the launch. */
function started(now = NOW, project = PROJECT): CuratorPass {
  const pass = claimPass({ project, repoDir: dir, now });
  if (!pass) throw Error("expected a due pass");
  return patchPass(pass.id, { state: "running", launchedAt: iso(now), conversationId: `conversation_${pass.id}` })!;
}
const end = (pass: CuratorPass, now: number, failure: string | null = null) => {
  settle(pass, { sources: { ...defaultSeatTickSources(), now: () => now }, archive: () => {} }, failure);
  return readPass(pass.id)!;
};
const commit = (pass: CuratorPass, scope: string, edits: Partial<CurationApply> = {}, now = NOW + 1) => {
  const row = roleMemoryCollection()!.get(`s:${scope}`);
  if (row?.kind !== "scope") throw Error("scope missing");
  applyCuration(pass, { scopes: [{ scope, revision: row.revision, order: row.active.slice().reverse() }], ...edits }, iso(now));
};
const due = (now: number) => curationStatus(PROJECT, now).due;

test("a turn that ends without one answered read has not succeeded", async () => {
  rule(BUILDER, "r_one");
  const pass = started();
  const broken = spyOn(viewSource, "scopeInventory").mockImplementation(() => { throw Error("fixture read deadline"); });
  try { await expect(readCuration(pass)).rejects.toThrow("fixture read deadline"); } finally { broken.mockRestore(); }
  const held = end(pass, NOW + MINUTE);
  expect(held).toMatchObject({ state: "failed", outcome: "unread", failure: "rules-unread", launchDetail: "fixture read deadline", evidence: { readFailures: 1 } });
  expect(passReason(held, NOW)).toContain("fixture read deadline");
});

/** Answers the list, then fails every later read of a scope's rules. */
const failingScopeReads = () => spyOn(viewSource, "roleScopeReadMetadata").mockImplementation(() => { throw Error("fixture scope deadline"); });

const failRead = async (pass: CuratorPass, scope: string) => {
  const broken = failingScopeReads();
  try { await expect(readCuration(pass, scope)).rejects.toThrow("fixture scope deadline"); } finally { broken.mockRestore(); }
};

test("an answered list whose scope reads all fail is no read of the rules", async () => {
  rule(BUILDER, "r_one");
  for (const at of [NOW, NOW + 17 * MINUTE]) {
    const pass = started(at);
    await readCuration(pass);
    await failRead(pass, BUILDER);
    expect(end(pass, at + MINUTE)).toMatchObject({ state: "failed", outcome: "unread", failure: "rules-unread", launchDetail: "fixture scope deadline", unfinished: [BUILDER] });
  }
  // The scope is known, so the notice names it.
  expect(curationTroubleNotices([PROJECT])).toMatchObject([{ scopes: [BUILDER], cause: "rules-unread: fixture scope deadline" }]);
});

test("a partial pass keeps the cause of its failed read, for the reader and for the seat", async () => {
  rule(BUILDER, "r_one"); rule(OWN, "r_two"); rule("machine", "r_three");
  for (const [at, read, left] of [[NOW, BUILDER, [OWN, "machine"]], [NOW + 17 * MINUTE, "machine", [OWN]]] as const) {
    const pass = started(at);
    await readCuration(pass);
    await readCuration(pass, read);
    await failRead(pass, OWN);
    const held = end(pass, at + MINUTE);
    expect(held).toMatchObject({ state: "partial", outcome: "partial", failure: null, partialReason: "incomplete", launchDetail: "fixture scope deadline" });
    expect(held.unfinished!.toSorted()).toEqual([...left].toSorted());
    expect(passReason(held, at)).toContain("fixture scope deadline");
  }
  expect(curationTroubleNotices([PROJECT])).toMatchObject([{ scopes: [OWN], cause: "incomplete: fixture scope deadline" }]);
});

test("completed reads rotate five equal scopes without writing to the rule store", async () => {
  const all = [BUILDER, OWN, "machine", crossProjectRoleScope("builder"), roleScope(PROJECT, "architect")];
  all.forEach((scope, index) => rule(scope, "r_rotation_" + index));
  const before = roleMemoryCollection()!.revision(), p = started();
  const { reviewScopes } = await readCuration(p);
  expect(reviewScopes).toHaveLength(4);
  for (const scope of reviewScopes) {
    expect(await readCuration(p, scope)).toMatchObject({ reviewComplete: true });
  }
  expect(end(p, NOW + MINUTE)).toMatchObject({ state: "succeeded", outcome: "reviewed" });
  const next = started(NOW + CURATION_INTERVAL_MS + 2 * MINUTE);
  const list = await readCuration(next);
  expect(list.reviewScopes[0]).toBe(all.find(scope => !reviewScopes.includes(scope))!);
  expect(list.reviewScopes).toHaveLength(4);
  expect(roleMemoryCollection()!.revision()).toBe(before);
  const stale = reviewScopes.find(value => !list.reviewScopes.includes(value))!;
  rule(stale, "r_added_after_review");
  expect((await readCuration(next)).reviewScopes).toContain(stale);
});

test.each(["read", "committed"])("a scope changed after its last %s stays open at settlement", async kind => {
  rule(BUILDER, "r_first");
  const pass = started();
  await readCuration(pass);
  expect(await readCuration(pass, BUILDER)).toMatchObject({ reviewComplete: true, revision: 1 });
  if (kind === "committed") commit(pass, BUILDER);
  rule(BUILDER, "r_after");
  const settled = end(pass, NOW + MINUTE);
  expect(settled.state).toBe("partial");
  expect(settled.unfinished).toEqual([BUILDER]);
  expect(settled.checkpoint?.[BUILDER]).toBeUndefined();
  expect((await readCuration(started(NOW + 17 * MINUTE))).reviewScopes).toContain(BUILDER);
});

test.each(["read", "previous commit", "repaired"])("a writer busy before edit intent cannot erase the obligation after a completed %s", async kind => {
  rule(BUILDER, "r_first");
  const pass = started();
  await readCuration(pass);
  expect(await readCuration(pass, BUILDER)).toMatchObject({ reviewComplete: true });
  if (kind === "previous commit") commit(pass, BUILDER);
  const db = new Database(path.join(dir, "state.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  try {
    await expect(waitForStateLock("test.pre-intent", () =>
      recordApplyIntent(pass.id, [{ scope: BUILDER }], "refused-before-start"), { waitMs: 35 })).rejects.toThrow();
  } finally { db.exec("ROLLBACK"); db.close(); }
  if (kind === "repaired") commit(pass, BUILDER);
  const done = end(pass, NOW + MINUTE);
  expect(done.state).toBe(kind === "repaired" ? "succeeded" : "partial");
  if (kind !== "repaired") {
    expect(done.unfinished).toEqual([BUILDER]);
    expect(done.checkpoint?.[BUILDER]).toBeUndefined();
  }
});

test("settlement fences an edit arriving after the last journal listing", async () => {
  rule(BUILDER, "r_first");
  const pass = started();
  await readCuration(pass);
  await readCuration(pass, BUILDER);
  const read = fs.readdirSync;
  let reached = false, refused = false, published = false;
  const listing = spyOn(fs, "readdirSync").mockImplementation(((pathName: string, ...args: unknown[]) => {
    try { return Reflect.apply(read, fs, [pathName, ...args]); }
    finally {
      if (!reached && typeof pathName === "string" && pathName.includes("pending-edits")) {
        reached = true;
        try {
          rememberEdit(pass.id, "overlap", { [BUILDER]: 1 });
          published = true;
        } catch (error) { refused = error instanceof FileTransactionBusyError; }
      }
    }
  }) as typeof fs.readdirSync);
  try {
    const result = end(pass, NOW + MINUTE);
    expect(reached).toBe(true);
    expect(published).toBe(false);
    expect(refused).toBe(true);
    recordApplyIntent(pass.id, [{ scope: BUILDER }], "late");
    expect(pendingEdits(pass.id)).toEqual({});
    expect(result.state).toBe("succeeded");
    expect(result.unfinished ?? []).toEqual([]);
  } finally { listing.mockRestore(); }
});

test("a small tidy scope read to the end is a finished pass and earns no retry", async () => {
  rule(BUILDER, "r_one");
  const pass = started();
  const list = await readCuration(pass);
  expect(list.reviewScopes).toEqual([BUILDER]);
  expect(await readCuration(pass, BUILDER)).toMatchObject({ reviewComplete: true });
  const held = end(pass, NOW + MINUTE);
  expect(held).toMatchObject({ state: "succeeded", outcome: "reviewed", failure: null, counts: { calls: 0, changed: 0 } });
  expect(held.unsettled).toBeUndefined();
  expect(due(NOW + 20 * MINUTE)).toBe(false);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
});

test("a pass that changed rules says so", async () => {
  const id = rule(BUILDER, "r_one");
  const pass = started();
  await readCuration(pass);
  await readCuration(pass, BUILDER);
  commit(pass, BUILDER, { rewrite: [{ id, rule: "Read the named scope before every stored change.", note: "Names the check." }] });
  expect(end(pass, NOW + MINUTE)).toMatchObject({ state: "succeeded", outcome: "changed", counts: { calls: 1, changed: 1 } });
});

test("a turn that leaves an assigned scope unread is partial, and the retry takes only what is left", async () => {
  const id = rule(BUILDER, "r_one");
  rule(OWN, "r_two");
  const pass = started();
  await readCuration(pass);
  await readCuration(pass, BUILDER);
  commit(pass, BUILDER, { rewrite: [{ id, rule: "Read the named scope before every stored change.", note: "Names the check." }] });
  expect(end(pass, NOW + MINUTE)).toMatchObject({ state: "partial", outcome: "partial", partialReason: "incomplete", unfinished: [OWN], unsettled: 1 });
  const next = started(NOW + 17 * MINUTE);
  expect(next).toMatchObject({ resumedFrom: pass.id, unsettled: 1 });
  expect((await readCuration(next)).reviewScopes).toEqual([OWN]);
  // Reading alone finishes a tidy scope, so the resumed pass ends the streak.
  await readCuration(next, OWN);
  const held = end(next, NOW + 18 * MINUTE);
  expect(held).toMatchObject({ state: "succeeded", outcome: "reviewed" });
  expect(held.unsettled).toBeUndefined();
});

test("a reviewed scope stays finished in the pass that resumes, until a lesson changes it", async () => {
  rule(BUILDER, "r_one"); rule(OWN, "r_two");
  const pass = started();
  await readCuration(pass);
  await readCuration(pass, BUILDER);
  expect(end(pass, NOW + MINUTE)).toMatchObject({ state: "partial", failure: null, partialReason: "incomplete", unfinished: [OWN], checkpoint: { [BUILDER]: 1 } });
  const next = started(NOW + 17 * MINUTE);
  expect((await readCuration(next)).reviewScopes).toEqual([OWN]);
  rule(BUILDER, "r_three");
  expect((await readCuration(next)).reviewScopes.toSorted()).toEqual([OWN, BUILDER].toSorted());
});

const CUT_SHORT = [
  ["host-died", { failure: "host-died", partialReason: "interrupted" }, "the agent process stopped before finishing"],
  ["turn-error", { failure: "turn-error", partialReason: "interrupted" }, "the agent turn failed"],
  ["timed-out", { failure: null, partialReason: "timed-out" }, "the time limit ended the turn"],
] as const;
test.each(CUT_SHORT)("a turn cut short by %s leaves a scope it had only read to the retry", async (failure, recorded, cause) => {
  rule(BUILDER, "r_one");
  const pass = started();
  await readCuration(pass);
  expect(await readCuration(pass, BUILDER)).toMatchObject({ reviewComplete: true });
  const held = end(pass, NOW + MINUTE, failure);
  expect(held).toMatchObject({ state: "partial", outcome: "partial", ...recorded, unfinished: [BUILDER], unsettled: 1, checkpoint: {} });
  expect(passReason(held, NOW)).toBe(`${cause}; 1 of 1 scopes left`);
  const next = started(NOW + 17 * MINUTE);
  expect((await readCuration(next)).reviewScopes).toEqual([BUILDER]);
});

test.each(CUT_SHORT)("a turn cut short by %s after its last commit is finished", async failure => {
  rule(BUILDER, "r_one"); rule(OWN, "r_two");
  const pass = started();
  await readCuration(pass);
  for (const scope of [BUILDER, OWN]) { await readCuration(pass, scope); commit(pass, scope); }
  const held = end(pass, NOW + MINUTE, failure);
  expect(held).toMatchObject({ state: "succeeded", outcome: "reviewed", failure: null });
  expect(held.unsettled).toBeUndefined();
});

test("a turn cut short keeps no scope it read for comparison only", async () => {
  // Four scopes are assigned at most; the fifth is read beside them.
  const scopes = [BUILDER, OWN, "machine", crossProjectRoleScope("builder"), roleScope(PROJECT, "orchestrator")];
  scopes.forEach((scope, index) => rule(scope, `r_${index}`));
  const pass = started();
  const { reviewScopes } = await readCuration(pass);
  const beside = scopes.find(scope => !reviewScopes.includes(scope))!;
  await readCuration(pass, reviewScopes[0]!); commit(pass, reviewScopes[0]!);
  await readCuration(pass, beside);
  const held = end(pass, NOW + MINUTE, "timed-out");
  expect(held.unfinished).toEqual(reviewScopes.slice(1));
  expect(held.checkpoint).toEqual({ [reviewScopes[0]!]: 2 });
});

test.each(["reviewed", "open"])("a timed-out pass settles its committed archive scope by each disposition (%s)", async status => {
  const reviewed = status === "reviewed";
  const archived = rule(OWN, "r_pending_review", { state: "archived", reason: "budget" });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const row = tx.get(`s:${OWN}`);
    if (row?.kind !== "scope") throw Error("missing scope");
    tx.put({ ...row, active: [] });
  });
  const p = started();
  expect(p.budgetSweepCandidates).toEqual({ [OWN]: [archived] });
  expect((await readCuration(p)).reviewScopes).toEqual([OWN]);
  await readCuration(p, OWN);
  commit(p, OWN, reviewed ? { reviewArchive: [{ id: archived, reason: "stale", note: "The active instructions now cover this topic." }] } : {});
  const held = end(p, NOW + MINUTE, "timed-out");
  expect(held.state).toBe(reviewed ? "succeeded" : "partial");
  expect(held.unsettled).toBe(reviewed ? undefined : 1);
  if (!reviewed) expect(held.checkpoint?.[OWN]).toBeUndefined();
});

test("a mixed interrupted pass keeps an unfinished archive out of the next checkpoint", async () => {
  const archived = rule(OWN, "r_waiting_archive", { state: "archived", reason: "budget" });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const held = tx.get(`s:${OWN}`);
    if (held?.kind !== "scope") throw Error("missing fixture scope");
    tx.put({ ...held, active: [] });
  });
  rule(BUILDER, "r_unfinished");
  const p = started();
  expect(p.budgetSweepCandidates?.[OWN]).toEqual([archived]);
  expect((await readCuration(p)).reviewScopes.toSorted()).toEqual([OWN, BUILDER].toSorted());
  await readCuration(p, OWN);
  commit(p, OWN);
  const finished = end(p, NOW + MINUTE, "timed-out");
  expect(finished.state).toBe("partial");
  expect(finished.checkpoint?.[OWN]).toBeUndefined();
  expect(finished.unfinished?.toSorted()).toEqual([OWN, BUILDER].toSorted());
  const next = started(NOW + 17 * MINUTE);
  expect((await readCuration(next)).reviewScopes.toSorted()).toEqual([OWN, BUILDER].toSorted());
});

test.each(["unrepaired", "repaired"])("an edit outside the initial list uses the same total as the retry (%s)", async outcome => {
  rule(BUILDER, "r_extra");
  const p = started();
  patchPass(p.id, { evidence: { assigned: [], readAt: iso(NOW) } });
  recordApplyIntent(p.id, [{ scope: BUILDER }]);
  if (outcome === "repaired") commit(p, BUILDER);
  const held = end(p, NOW + MINUTE);
  if (outcome === "repaired") expect(held.state).toBe("succeeded");
  else {
    expect(held.unfinished).toEqual([BUILDER]);
    expect(passReason(held, NOW + MINUTE)).toContain("1 of 1 scopes left");
  }
});

test("a pass that leaves archive work open keeps the scopes it reviewed", async () => {
  rule(BUILDER, "r_one");
  rule(OWN, "r_archived", { state: "archived", reason: "budget" });
  const pass = started();
  expect(pass.budgetSweepCandidates).toEqual({ [OWN]: ["r_archived"] });
  const { reviewScopes } = await readCuration(pass);
  expect(reviewScopes.toSorted()).toEqual([OWN, BUILDER].toSorted());
  for (const scope of reviewScopes) await readCuration(pass, scope);
  const held = end(pass, NOW + MINUTE);
  expect(held).toMatchObject({ state: "partial", partialReason: "incomplete", failure: "budget-sweep-incomplete: 1 scopes" });
  expect(held.checkpoint).toEqual({ [BUILDER]: 1 });
  const next = started(NOW + 17 * MINUTE);
  expect(next).toMatchObject({ resumedFrom: pass.id, budgetSweepCandidates: { [OWN]: ["r_archived"] } });
  expect((await readCuration(next)).reviewScopes).toEqual([OWN]);
});

test("the emergency switch leaves an already claimed pass unchanged before edit admission", async () => {
  rule(BUILDER, "r_one");
  const pass = started();
  await readCuration(pass);
  const before = readPass(pass.id), enabled = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    expect(() => recordApplyIntent(pass.id, [{ scope: BUILDER }])).toThrow(/switched off/);
    expect(readPass(pass.id)).toEqual(before);
  } finally {
    if (enabled === undefined) delete process.env.LLV_ROLE_MEMORY;
    else process.env.LLV_ROLE_MEMORY = enabled;
  }
});

test("a refused edit that nothing replaced leaves its scope open; a later commit closes it", async () => {
  rule(BUILDER, "r_one");
  const refused = started();
  await readCuration(refused); await readCuration(refused, BUILDER);
  recordApplyIntent(refused.id, [{ scope: BUILDER }]);
  expect(end(refused, NOW + MINUTE)).toMatchObject({ outcome: "partial", unfinished: [BUILDER] });
  const repaired = started(NOW + 17 * MINUTE);
  await readCuration(repaired); await readCuration(repaired, BUILDER);
  recordApplyIntent(repaired.id, [{ scope: BUILDER }]);
  commit(repaired, BUILDER, {}, NOW + 18 * MINUTE);
  expect(end(repaired, NOW + 19 * MINUTE)).toMatchObject({ state: "succeeded", outcome: "reviewed" });
});

test("a scope over its bound is finished only by an edit", async () => {
  for (let index = 0; index * 300 <= ROLE_MEMORY_BOUND; index++) rule(BUILDER, `r_${index}`, { rule: "x".repeat(300) });
  const pass = started();
  const list = await readCuration(pass);
  expect(list.scopes.find(row => row.scope === BUILDER)!.chars).toBeGreaterThan(ROLE_MEMORY_BOUND);
  let cursor: string | undefined;
  for (;;) {
    const page = await readCuration(pass, BUILDER, cursor) as { reviewComplete: boolean; cursor: string | null };
    if (page.reviewComplete) break;
    cursor = page.cursor!;
  }
  expect(end(pass, NOW + MINUTE)).toMatchObject({ outcome: "partial", unfinished: [BUILDER] });
});

test("an interrupted pass keeps its work and the cause; one that never started is told apart", async () => {
  rule(BUILDER, "r_one"); rule(OWN, "r_two");
  const pass = started();
  await readCuration(pass); await readCuration(pass, BUILDER);
  commit(pass, BUILDER);
  const held = end(pass, NOW + MINUTE, "host-died");
  expect(held).toMatchObject({ state: "partial", outcome: "partial", failure: "host-died", counts: { calls: 1 }, checkpoint: { [BUILDER]: 2 } });
  expect(passReason(held, NOW)).toBe("the agent process stopped before finishing; 1 of 2 scopes left");
  const unlaunched = claimPass({ project: PROJECT, repoDir: dir, now: NOW + 17 * MINUTE })!;
  expect(end(unlaunched, NOW + 18 * MINUTE, "launch-refused")).toMatchObject({ state: "failed", outcome: "not-started", failure: "launch-refused" });
});

test("a pass claimed by an earlier release keeps the older reading", () => {
  rule(BUILDER, "r_one");
  const pass = started();
  patchPass(pass.id, { evidence: undefined });
  const held = end(pass, NOW + MINUTE);
  expect(held).toMatchObject({ state: "succeeded", failure: null });
  expect(held.outcome).toBeUndefined();
  expect(launchState(held, NOW)).toBeNull();
});

test("two short retries, then the ordinary interval, also in a fresh process", () => {
  rule(BUILDER, "r_one");
  let now = NOW;
  for (const [streak, wait] of [[1, 15], [2, 30]] as const) {
    expect(end(started(now), now + MINUTE)).toMatchObject({ outcome: "unread", unsettled: streak });
    expect(due(now + (wait + 1) * MINUTE - 1)).toBe(false);
    expect(claimPass({ project: PROJECT, repoDir: dir, now: now + (wait + 1) * MINUTE - 1 })).toBeNull();
    now += (wait + 1) * MINUTE;
    expect(due(now)).toBe(true);
  }
  expect(end(started(now), now + MINUTE)).toMatchObject({ unsettled: 3 });
  const child = Bun.spawnSync([process.execPath, "--eval", `
    import { claimPass, curationStatus } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const at = ${now + MINUTE}, project = ${JSON.stringify(PROJECT)};
    const early = claimPass({ project, repoDir: null, now: at + ${CURATION_INTERVAL_MS} - 1 });
    const status = curationStatus(project, at + ${60 * MINUTE});
    const next = claimPass({ project, repoDir: null, now: at + ${CURATION_INTERVAL_MS} });
    console.log(JSON.stringify({ early, due: status.due, nextAt: status.nextAt, unsettled: next?.unsettled }));
  `], { env: { ...process.env } });
  assertStateChildSuccess(child.exitCode, child.stderr.toString());
  expect(JSON.parse(child.stdout.toString())).toEqual({ early: null, due: false, nextAt: iso(now + MINUTE + CURATION_INTERVAL_MS), unsettled: 3 });
}, 20_000);

test("a launch that fails during a retry spends that retry", () => {
  rule(BUILDER, "r_one");
  end(started(), NOW + MINUTE);
  const retry = claimPass({ project: PROJECT, repoDir: dir, now: NOW + 16 * MINUTE })!;
  expect(end(retry, NOW + 17 * MINUTE, "launch-refused")).toMatchObject({ outcome: "not-started", unsettled: 2 });
  const last = claimPass({ project: PROJECT, repoDir: dir, now: NOW + 47 * MINUTE })!;
  expect(end(last, NOW + 48 * MINUTE, "launch-refused")).toMatchObject({ unsettled: 3 });
  expect(due(NOW + 80 * MINUTE)).toBe(false);
});

test("the emergency switch pauses curator notices and their acknowledgment without losing the episode", async () => {
  rule(BUILDER, "r_hold_notice");
  for (const t of [NOW, NOW + 17 * MINUTE]) {
    const current = started(t);
    await readCuration(current);
    end(current, t + MINUTE);
  }
  const pending = curationTroubleNotices([PROJECT]);
  expect(pending).toHaveLength(1);
  const previous = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    expect(curationTroubleNotices([PROJECT])).toEqual([]);
    acknowledgeCurationTrouble([PROJECT], pending[0]);
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous;
  }
  expect(curationTroubleNotices([PROJECT])).toEqual(pending);
  acknowledgeCurationTrouble([PROJECT], pending[0]);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
});

test("the seat hears once after two failures of one scope and once when it works again", async () => {
  rule(BUILDER, "r_one"); rule(OWN, "r_two");
  const fail = async (now: number) => {
    const pass = started(now);
    await readCuration(pass);
    if (now === NOW) await readCuration(pass, BUILDER);
    return end(pass, now + MINUTE);
  };
  await fail(NOW);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
  const second = await fail(NOW + 17 * MINUTE);
  const notice = { episode: second.id, recovered: null, scopes: [OWN], cause: "incomplete" };
  expect(curationTroubleNotices([PROJECT])).toEqual([notice]);
  expect(curationTroubleNotices(["another-project"])).toEqual([]);
  acknowledgeCurationTrouble([PROJECT], notice);
  await fail(NOW + 48 * MINUTE);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
  const works = started(NOW + 60 * MINUTE + CURATION_INTERVAL_MS);
  await readCuration(works); await readCuration(works, OWN);
  expect(end(works, NOW + 61 * MINUTE + CURATION_INTERVAL_MS)).toMatchObject({ outcome: "reviewed" });
  expect(curationTroubleNotices([PROJECT])).toEqual([{ ...notice, recovered: works.id }]);
  acknowledgeCurationTrouble([PROJECT], { episode: second.id, recovered: works.id });
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
});

const HOST_B = "outcome-host-b";
test("a scope every project reads has one recipient, whichever project hosts the passes", async () => {
  rule("machine", "r_shared");
  const run = async (project: string, now: number, works = false) => {
    const pass = started(now, project);
    expect((await readCuration(pass)).reviewScopes).toEqual(["machine"]);
    if (works) await readCuration(pass, "machine");
    return end(pass, now + MINUTE);
  };
  await run(PROJECT, NOW);
  const second = await run(PROJECT, NOW + 17 * MINUTE);
  const failing = { episode: second.id, recovered: null, scopes: ["machine"], cause: "incomplete" };
  // The other host fails it too, before and after the first seat was told.
  await run(HOST_B, NOW + 20 * MINUTE);
  expect(curationTroubleNotices([PROJECT])).toEqual([failing]);
  expect(curationTroubleNotices([HOST_B])).toEqual([]);
  acknowledgeCurationTrouble([PROJECT], failing);
  await run(HOST_B, NOW + 37 * MINUTE);
  expect(curationTroubleNotices([PROJECT, HOST_B])).toEqual([]);
  const works = await run(HOST_B, NOW + 70 * MINUTE, true);
  expect(works.outcome).toBe("reviewed");
  expect(curationTroubleNotices([HOST_B])).toEqual([]);
  expect(curationTroubleNotices([PROJECT])).toEqual([{ ...failing, recovered: works.id }]);
  acknowledgeCurationTrouble([PROJECT], { episode: second.id, recovered: works.id });
  expect(curationTroubleNotices([PROJECT, HOST_B])).toEqual([]);
});

test("one seat's acknowledgement leaves the other project's notice of the same pass", async () => {
  const theirs = projectScope(HOST_B);
  rule(OWN, "r_one"); rule(theirs, "r_theirs");
  // An archive of the other project brings its scope into this pass.
  roleMemoryCollection(true)!.boundedPatch(2, tx => {
    const active = tx.get("r:r_theirs");
    if (active?.kind === "rule") tx.put({ ...active, id: "r_archived", state: "archived", reason: "budget" });
  });
  const run = async (now: number, works = false) => {
    const pass = started(now);
    const list = await readCuration(pass);
    expect(list.reviewScopes.toSorted()).toEqual([OWN, theirs].toSorted());
    if (works) {
      for (const scope of list.reviewScopes) await readCuration(pass, scope);
      // The second project also has a mandatory archive review. Its seat
      // must hear recovery only after that disposition is durable.
      commit(pass, theirs, { reviewArchive: [{ id: "r_archived", reason: "stale", note: "The current project rule covers the earlier guidance." }] }, now + 1);
    }
    const settled = end(pass, now + MINUTE);
    if (works) expect(settled.state).toBe("succeeded");
    return settled;
  };
  const failingBoth = async (at: number) => { await run(at); return (await run(at + 17 * MINUTE)).id; };
  const episode = await failingBoth(NOW);
  const shows = (project: string) => curationTroubleNotices([project]).map(({ episode, recovered, scopes }) => ({ episode, recovered, scopes }));
  acknowledgeCurationTrouble([PROJECT], { episode, recovered: null });
  expect(shows(PROJECT)).toEqual([]);
  expect(shows(HOST_B)).toEqual([{ episode, recovered: null, scopes: [theirs] }]);
  acknowledgeCurationTrouble([HOST_B], { episode, recovered: null });
  const recovered = (await run(NOW + 48 * MINUTE, true)).id;
  acknowledgeCurationTrouble([PROJECT], { episode, recovered });
  expect(shows(PROJECT)).toEqual([]);
  expect(shows(HOST_B)).toEqual([{ episode, recovered, scopes: [theirs] }]);
});

test("a trouble nobody was told about ends silently, and a failure behind an unheard recovery starts a new count", () => {
  const fail = [{ key: "pass:p", project: "p", cause: "x" }];
  const one = foldTroubles(undefined, "a", fail, []), two = foldTroubles(one, "b", fail, [])!;
  expect(foldTroubles(one, "a", fail, [])!["pass:p"]!.episode).toBeUndefined();
  expect(two["pass:p"]).toMatchObject({ episode: "b", passes: ["a", "b"] });
  expect(foldTroubles(two, "c", [], ["pass:p"])).toBeUndefined();
  const back = foldTroubles(foldTroubles(acknowledgeTrouble(two, ["p"], "b", null), "c", [], ["pass:p"]), "d", fail, [])!;
  expect(back["pass:p"]).toMatchObject({ recovered: "c", passes: ["d"] });
  expect(acknowledgeTrouble(back, ["p"], "b", "c")).toEqual({ "pass:p": { project: "p", passes: ["d"], cause: "x" } });
});

test.each([["abandoned: designated seat changed", 0], ["no-account", 0], ["launch-refused", 1]] as const)("two passes ended by %s raise %i notices", (failure, notices) => {
  rule(BUILDER, "r_one");
  for (const at of [0, CURATION_INTERVAL_MS + MINUTE]) end(claimPass({ project: PROJECT, repoDir: dir, now: NOW + at })!, NOW + at, failure);
  expect(curationTroubleNotices([PROJECT])).toHaveLength(notices);
});

test("the judgement uses recorded facts only", () => {
  const judge = (evidence: CuratorPass["evidence"], failure: string | null = null, calls = 0, committed: string[] = []) =>
    judgePass({ evidence, conversationId: "conversation_fixture", transcriptPath: null }, failure, { calls, changed: 0 }, new Set(committed)).outcome;
  // The curator saw one page of one scope and never the list.
  expect(judge({ readAt: iso(NOW) })).toBe("partial");
  // Nothing was assigned: the list itself is the whole review.
  expect(judge({ readAt: iso(NOW), assigned: [] })).toBe("reviewed");
  expect(judge({}, "timed-out")).toBe("unread");
  // A failed read counts against the pass only while no rule was seen and
  // something was there to read.
  const failedRead = { readAt: iso(NOW), readFailures: 1, readFailure: "fixture" };
  expect(judge({ ...failedRead, assigned: [BUILDER] }, "timed-out")).toBe("unread");
  expect(judge({ ...failedRead, assigned: [BUILDER], rulesRead: true })).toBe("partial");
  expect(judge({ ...failedRead, assigned: [BUILDER, OWN] }, null, 1, [BUILDER])).toBe("partial");
  expect(judge({ ...failedRead, assigned: [] })).toBe("reviewed");
  // The time limit after the last commit takes nothing away; a read alone may
  // have died before its judgement.
  expect(judge({ readAt: iso(NOW), assigned: [BUILDER], reviewed: { [BUILDER]: 1 } }, "timed-out", 1, [BUILDER])).toBe("reviewed");
  expect(judge({ readAt: iso(NOW), assigned: [BUILDER], reviewed: { [BUILDER]: 1 } }, "timed-out")).toBe("partial");
  // A turn that ended by itself over an import gap still judged what it read.
  expect(judgePass({ evidence: { readAt: iso(NOW), assigned: [BUILDER, OWN], reviewed: { [BUILDER]: 1 } }, conversationId: "conversation_fixture", transcriptPath: null,
    importBatch: { importId: "fixture", candidates: [] } }, "import-accounting: 1 occurrence", { calls: 0, changed: 0 }, new Set()))
    .toMatchObject({ outcome: "partial", partialReason: "incomplete", failure: "import-accounting: 1 occurrence", unfinished: [OWN] });
  expect(judge({ readAt: iso(NOW), assigned: [BUILDER, OWN], reviewed: { [BUILDER]: 1 } }, "timed-out")).toBe("partial");
  // A committed call proves the read even if its own record was lost.
  expect(judge({}, null, 1, [BUILDER])).toBe("reviewed");
});
