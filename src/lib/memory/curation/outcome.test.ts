import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { projectScope, roleMemoryCollection, roleScope } from "../roleStore";
import * as viewSource from "../roleViewSource";
import { CURATION_INTERVAL_MS, ROLE_MEMORY_BOUND, type RoleMemoryRule } from "../roleTypes";
import { settle } from "./admission";
import { applyCuration, type CurationApply } from "./apply";
import { launchState, passReason } from "./launchState";
import { acknowledgeTrouble, foldTroubles, judgePass } from "./outcome";
import { readCuration } from "./read";
import { acknowledgeCurationTrouble, claimPass, curationStatus, curationTroubleNotices, patchPass, readPass, recordApplyRefusal, type CuratorPass } from "./store";

const PROJECT = "outcome-fixture", MINUTE = 60_000;
const NOW = Date.parse("2026-10-20T12:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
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
function started(now = NOW): CuratorPass {
  const pass = claimPass({ project: PROJECT, repoDir: dir, now });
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
  expect(end(pass, NOW + MINUTE, "timed-out")).toMatchObject({ state: "partial", failure: null, partialReason: "timed-out", unfinished: [OWN], checkpoint: { [BUILDER]: 1 } });
  const next = started(NOW + 17 * MINUTE);
  expect((await readCuration(next)).reviewScopes).toEqual([OWN]);
  rule(BUILDER, "r_three");
  expect((await readCuration(next)).reviewScopes.toSorted()).toEqual([OWN, BUILDER].toSorted());
});

test("a refused edit that nothing replaced leaves its scope open; a later commit closes it", async () => {
  rule(BUILDER, "r_one");
  const refused = started();
  await readCuration(refused); await readCuration(refused, BUILDER);
  recordApplyRefusal(refused.id, [{ scope: BUILDER }]);
  expect(end(refused, NOW + MINUTE)).toMatchObject({ outcome: "partial", unfinished: [BUILDER] });
  const repaired = started(NOW + 17 * MINUTE);
  await readCuration(repaired); await readCuration(repaired, BUILDER);
  recordApplyRefusal(repaired.id, [{ scope: BUILDER }]);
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
  const notice = { episode: second.id, recovered: false, scopes: [OWN], cause: "incomplete" };
  expect(curationTroubleNotices([PROJECT])).toEqual([notice]);
  expect(curationTroubleNotices(["another-project"])).toEqual([]);
  acknowledgeCurationTrouble(second.id, false);
  await fail(NOW + 48 * MINUTE);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
  const works = started(NOW + 60 * MINUTE + CURATION_INTERVAL_MS);
  await readCuration(works); await readCuration(works, OWN);
  expect(end(works, NOW + 61 * MINUTE + CURATION_INTERVAL_MS)).toMatchObject({ outcome: "reviewed" });
  expect(curationTroubleNotices([PROJECT])).toEqual([{ ...notice, recovered: true }]);
  acknowledgeCurationTrouble(second.id, true);
  expect(curationTroubleNotices([PROJECT])).toEqual([]);
});

test("a trouble nobody was told about ends silently, and a failure behind an unheard recovery starts a new count", () => {
  const fail = [{ key: "pass:p", project: "p", cause: "x" }];
  const one = foldTroubles(undefined, "a", fail, []), two = foldTroubles(one, "b", fail, [])!;
  expect(foldTroubles(one, "a", fail, [])!["pass:p"]!.episode).toBeUndefined();
  expect(two["pass:p"]).toMatchObject({ episode: "b", passes: ["a", "b"] });
  expect(foldTroubles(two, "c", [], ["pass:p"])).toBeUndefined();
  const back = foldTroubles(foldTroubles(acknowledgeTrouble(two, "b", false), "c", [], ["pass:p"]), "d", fail, [])!;
  expect(back["pass:p"]).toMatchObject({ recovered: "c", passes: ["d"] });
  expect(acknowledgeTrouble(back, "b", true)).toEqual({ "pass:p": { project: "p", passes: ["d"], cause: "x" } });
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
  // The time limit after the last assigned scope takes nothing away.
  expect(judge({ readAt: iso(NOW), assigned: [BUILDER], reviewed: { [BUILDER]: 1 } }, "timed-out")).toBe("reviewed");
  expect(judge({ readAt: iso(NOW), assigned: [BUILDER, OWN], reviewed: { [BUILDER]: 1 } }, "timed-out")).toBe("partial");
  // A committed call proves the read even if its own record was lost.
  expect(judge({}, null, 1, [BUILDER])).toBe("reviewed");
});
