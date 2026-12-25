import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_INPUT_SCHEMAS } from "@/lib/mcp/server";
import { closeStateWriterConnections } from "@/lib/state/sqliteStateStore";
import { ruleMarks } from "../ruleMarks";
import { deleteRule, keepRuleForOperator, leaveLessons, recordLessonRequest, restoreRule, roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import { ruleFactsDatabase } from "../roleViewSource";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { readCuration, reviewBatch } from "./read";
import { claimPass, patchPass, type CuratorPass } from "./store";

/* "Worth a check" from the two things that set it to the curator's decision
   that clears it, through the curator's own reads and writes. */

const PROJECT = "checks-fixture";
const SCOPE = `role:${PROJECT}:builder`, QUIET = `role:${PROJECT}:reviewer`;
const NOW = Date.parse("2026-10-11T00:00:00Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const id = (n: number) => `r_${n.toString(16).padStart(16, "0")}`;
const previous = process.env.LLV_STATE_DIR;
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "rule-checks-")); process.env.LLV_STATE_DIR = root; });
afterEach(() => {
  closeStateWriterConnections();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seed(scope: string, rules: Partial<RoleMemoryRule>[]) {
  roleMemoryCollection(true)!.boundedPatch(20, tx => {
    for (const extra of rules) tx.put({ kind: "rule", id: id(1), scope, rule: `Inspect the stored sample ${extra.id} before changing it.`, why: "An earlier change was accepted unseen.",
      state: "active", hints: [], source: { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
      createdAt: at(-60), changedAt: at(-60), ...extra });
    tx.put({ kind: "scope", scope, revision: 1, active: rules.map(rule => rule.id!), history: [] });
  });
}
let reports = 0;
const reportKey = (n: number) => `q:lane-${n}:build:1`;
beforeEach(() => { reports = 0; });
function report(rule: string, minutes: number) {
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ kind: "request", project: PROJECT, roleId: "builder", pipelineId: `lane-${++reports}`, stageId: "build", attempt: 1,
    conversationId: "conversation_fixture", at: at(-120), usageAt: at(minutes), ruleIds: [], none: "Nothing new.", misled: [rule] }));
}
const mark = (rule: string) => ruleMarks(ruleFactsDatabase(), [rule]).get(rule)?.mark;
const row = (rule: string) => roleMemoryCollection()!.get(`r:${rule}`) as RoleMemoryRule;
const start = (minutes: number) => claimPass({ project: PROJECT, repoDir: root, now: NOW + minutes * 60_000 })!;
const end = (pass: CuratorPass, minutes: number) => patchPass(pass.id, { state: "succeeded", endedAt: at(minutes) });
async function read(pass: CuratorPass, minutes: number) {
  const page = await readCuration(pass, SCOPE, undefined, NOW + minutes * 60_000);
  if (!("rules" in page)) throw new Error("expected a scope page");
  return page;
}
function apply(pass: CuratorPass, minutes: number, order: string[], edits: Partial<CurationApply> = {}) {
  const held = roleMemoryCollection()!.get(`s:${SCOPE}`);
  return applyCuration(pass, { scopes: [{ scope: SCOPE, revision: held?.kind === "scope" ? held.revision : 0, order }], ...edits }, at(minutes));
}

test("both kinds of mark lead the pass, and keep, reword and remove each settle one with their reason", async () => {
  seed(QUIET, [{ id: id(9) }]);
  seed(SCOPE, [{ id: id(1), hints: ["email_address"] }, { id: id(2) }, { id: id(3) }, { id: id(4) }]);
  report(id(2), -30); report(id(2), -20); report(id(3), -25);
  expect([1, 2, 3, 4].map(n => mark(id(n)))).toEqual([
    { reasons: ["private"], at: at(-60) }, { reasons: ["misled"], at: at(-20), misled: 2 }, { reasons: ["misled"], at: at(-25), misled: 1 }, undefined]);

  const pass = start(0);
  const inventory = await readCuration(pass, undefined, undefined, NOW);
  if (!("reviewScopes" in inventory)) throw new Error("expected the inventory");
  expect(inventory.reviewScopes[0]).toBe(SCOPE);
  expect(inventory.scopes.find(held => held.scope === SCOPE)).toMatchObject({ worthACheck: 3 });
  expect(inventory.scopes.find(held => held.scope === QUIET)).not.toHaveProperty("worthACheck");
  const page = await read(pass, 1);
  expect(page.rules.slice(0, 3).map(rule => rule.id).sort()).toEqual([id(1), id(2), id(3)]);
  expect(page.rules[3]).not.toHaveProperty("worthACheck");

  apply(pass, 2, [id(1), id(2), id(4)], {
    keep: [{ id: id(1), note: "The address is an example,\n and it names nobody." }],
    rewrite: [{ id: id(2), rule: "Inspect the stored sample and its date before changing it.", note: "Both reports lacked the date." }],
    archive: [{ id: id(3), reason: "task-specific", note: "Nothing stores that sample now." }],
  });
  expect([1, 2, 3].map(n => mark(id(n)))).toEqual([undefined, undefined, undefined]);
  expect([1, 2, 3].map(n => row(id(n)).check)).toEqual([
    { at: at(2), through: "", pass: pass.id, decision: "keep", why: "The address is an example, and it names nobody." },
    { at: at(2), through: at(-20), reports: [reportKey(2)], pass: pass.id, decision: "reword", why: "Both reports lacked the date." },
    { at: at(2), through: at(-25), reports: [reportKey(3)], pass: pass.id, decision: "remove", why: "Nothing stores that sample now." }]);
  expect(row(id(4)).check).toBeUndefined();
  end(pass, 3);

  report(id(1), 10);
  expect(mark(id(1))).toEqual({ reasons: ["misled"], at: at(10), misled: 1 });
  const again = start(24 * 60);
  expect((await read(again, 24 * 60)).rules[0]).toMatchObject({ id: id(1), worthACheck: { misled: 1 }, check: { decision: "keep" } });
});

test("a rule the curator leaves without a decision keeps its mark, and so does a report it never read", async () => {
  seed(SCOPE, [{ id: id(1) }, { id: id(2) }]);
  report(id(1), -30); report(id(2), -30);
  const pass = start(0);
  await read(pass, 1);
  report(id(2), 2);
  apply(pass, 3, [id(2), id(1)], { keep: [{ id: id(2), note: "The first report named another rule." }] });
  expect(mark(id(1))).toEqual({ reasons: ["misled"], at: at(-30), misled: 1 });
  expect(mark(id(2))).toEqual({ reasons: ["misled"], at: at(2), misled: 1 });
  // The commit settled this scope, and the unread report opens it again.
  const inventory = await readCuration(pass, undefined, undefined, NOW + 4 * 60_000);
  if (!("reviewScopes" in inventory)) throw new Error("expected the inventory");
  expect(inventory.reviewScopes).toContain(SCOPE);
  await read(pass, 5);
  apply(pass, 6, [id(2), id(1)], { keep: [{ id: id(2), note: "The second report repeats the first." }] });
  expect([mark(id(1)) !== undefined, mark(id(2))]).toEqual([true, undefined]);
});

test("a decision made without reading the page settles nothing", () => {
  seed(SCOPE, [{ id: id(1) }]);
  report(id(1), -30);
  apply(start(0), 1, [id(1)], { keep: [{ id: id(1), note: "Never read." }] });
  expect(mark(id(1))).toMatchObject({ misled: 1 });
  expect(row(id(1)).check).toBeUndefined();
});

const accepted = { origin: "decision", project: PROJECT, roleId: null, fixRound: false, author: "clicked", reviewId: "fixture-review" } as const;
test.each([["accepted by form", { source: accepted }], ["returned", { keptByOperatorAt: at(-50) }]] as [string, Partial<RoleMemoryRule>][])(
  "a mark never opens a rule the owner %s to a rewrite or a removal, and keep settles it", async (_, held) => {
    seed(SCOPE, [{ id: id(1), ...held }, { id: id(2) }]);
    report(id(1), -30);
    const pass = start(0);
    await read(pass, 1);
    const note = "It is old.";
    expect(() => apply(pass, 2, [id(2)], { archive: [{ id: id(1), reason: "task-specific", note }] })).toThrow();
    expect(() => apply(pass, 2, [id(1), id(2)], { rewrite: [{ id: id(1), rule: "Inspect nothing before changing the sample.", note }] })).toThrow();
    expect([row(id(1)).state, row(id(1)).changedAt, mark(id(1))?.misled]).toEqual(["active", at(-60), 1]);
    apply(pass, 3, [id(1), id(2)], { keep: [{ id: id(1), note: "The report misread the rule." }] });
    expect([mark(id(1)), row(id(1)).check?.decision, row(id(1)).check?.why]).toEqual([undefined, "keep", "The report misread the rule."]);
    expect(row(id(1))).toMatchObject(held);
  });

test("keep refuses a rule that is unknown, named twice or edited in the same call", async () => {
  seed(SCOPE, [{ id: id(1) }, { id: id(2) }]);
  const pass = start(0), keep = { id: id(1), note: "It is right." };
  expect(() => apply(pass, 1, [id(1), id(2)], { keep: [{ id: id(7), note: "It is right." }] })).toThrow(expect.objectContaining({ code: "CURATE_INVALID" }));
  expect(() => apply(pass, 1, [id(1), id(2)], { keep: [keep, keep] })).toThrow(expect.objectContaining({ code: "CURATE_INVALID" }));
  expect(() => apply(pass, 1, [id(1), id(2)], { keep: [keep], rewrite: [{ id: id(1), rule: "Inspect the newest sample before changing it.", note: "Clearer." }] }))
    .toThrow(expect.objectContaining({ code: "CURATE_PARTITION" }));
  expect(row(id(1)).changedAt).toBe(at(-60));
});

test("undoing the pass returns the mark, and a removed rule carries one again only in use", async () => {
  seed(SCOPE, [{ id: id(1) }, { id: id(2) }]);
  report(id(1), -30); report(id(2), -30);
  const pass = start(0);
  await read(pass, 1);
  apply(pass, 2, [id(1), id(2)], { keep: [{ id: id(1), note: "It is right." }] });
  end(pass, 3);
  expect(mark(id(1))).toBeUndefined();
  await revertCuratorPass(pass.id, at(4));
  expect(mark(id(1))).toMatchObject({ misled: 1 });
  deleteRule(id(2), at(5));
  expect(mark(id(2))).toBeUndefined();
  restoreRule(id(2), at(6));
  expect(mark(id(2))).toMatchObject({ misled: 1 });
});

test("the curator's tool takes keep with an apply only, and each kept rule needs a reason", () => {
  const accepts = (args: object) => TOOL_INPUT_SCHEMAS.curate_rules.safeParse({ clientRequestId: "keep-fixture-request", ...args }).success;
  const scopes = [{ scope: SCOPE, revision: 1, order: [id(1)] }], keep = [{ id: id(1), note: "It is right." }];
  expect(accepts({ action: "apply", scopes, keep })).toBe(true);
  expect(accepts({ action: "apply", scopes, keep: [{ id: id(1), note: "  " }] })).toBe(false);
  expect(accepts({ action: "read", keep })).toBe(false);
});

test("two reports of one instant are told apart: the one the pass never read stays open", async () => {
  seed(SCOPE, [{ id: id(1) }]);
  report(id(1), 1);
  const pass = start(1);
  await read(pass, 1);
  report(id(1), 1);
  const keep = [{ id: id(1), note: "The report misread the rule." }];
  apply(pass, 2, [id(1)], { keep });
  expect(mark(id(1))).toEqual({ reasons: ["misled"], at: at(1), misled: 1 });
  await read(pass, 3);
  apply(pass, 4, [id(1)], { keep });
  expect([mark(id(1)), row(id(1)).check?.reports]).toEqual([undefined, [reportKey(1), reportKey(2)]]);
});

test("a report written through the lesson tool is always later than the reports before it", () => {
  seed(SCOPE, [{ id: id(1) }]);
  fs.mkdirSync(path.join(root, "role-memory"));
  using deliveries = new Database(path.join(root, "role-memory", "delivery.sqlite"));
  deliveries.exec("CREATE TABLE deliveries(body TEXT)");
  for (const n of [1, 2]) deliveries.query("INSERT INTO deliveries VALUES (?)").run(JSON.stringify({ schemaVersion: 1, conversationId: "conversation_fixture", confirmed: true,
    attempt: { pipelineId: `lane-tool-${n}`, stageId: "build", attempt: 1 }, rules: [{ id: id(1) }] }));
  for (const n of [1, 2]) {
    const from = { project: PROJECT, pipelineId: `lane-tool-${n}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" };
    recordLessonRequest({ ...from, at: at(-5) });
    leaveLessons({ request: from, source: from, none: "Nothing new.", now: at(1), lessons: [], misled: [id(1)] });
  }
  expect(mark(id(1))).toEqual({ reasons: ["misled"], at: new Date(Date.parse(at(1)) + 1).toISOString(), misled: 2 });
});

test("an ordinary rewrite leaves a privacy mark open until the curator decides, and a new hint opens another", async () => {
  seed(SCOPE, [{ id: id(1), hints: ["email_address"] }]);
  const rewrite = (n: number, minutes: number, rule: string) => {
    const from = { project: PROJECT, pipelineId: `lane-edit-${n}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" };
    recordLessonRequest({ ...from, at: at(minutes - 1) });
    leaveLessons({ request: from, source: from, none: null, now: at(minutes), lessons: [], rewrite: { id: id(1), rule, why: "An earlier change was accepted unseen." } });
  };
  rewrite(1, -30, "Inspect the stored sample and its owner before changing it.");
  rewrite(2, -20, "Inspect the stored sample, its owner and its date before changing it.");
  expect([row(id(1)).hints, mark(id(1))]).toEqual([[], { reasons: ["private"], at: at(-60) }]);
  const pass = start(0);
  expect((await read(pass, 1)).rules[0]).toMatchObject({ id: id(1), worthACheck: { reasons: ["private"] } });
  apply(pass, 2, [id(1)], { keep: [{ id: id(1), note: "The new words name nobody." }] });
  expect([mark(id(1)), row(id(1)).check]).toMatchObject([undefined, { decision: "keep", why: "The new words name nobody." }]);
  end(pass, 3);
  rewrite(3, 10, "Write to owner@example.com before changing the stored sample.");
  expect(mark(id(1))).toEqual({ reasons: ["private"], at: at(10) });
});

test.each([["at a later time", 5], ["in the same instant", 2]] as const)("an undo leaves a rule the owner took for theirs %s alone and undoes the rest", async (_, minutes) => {
  seed(SCOPE, [{ id: id(1) }, { id: id(2) }, { id: id(3) }]);
  const pass = start(0), note = "It reads better.";
  await read(pass, 1);
  apply(pass, 2, [id(1), id(2), id(3), `split:${id(3)}:1`], {
    rewrite: [{ id: id(1), rule: "Inspect the first sample and its date.", note }, { id: id(2), rule: "Inspect the second sample and its date.", note }],
    split: [{ id: id(3), note, parts: [{ to: SCOPE, rule: "Inspect the third sample before changing it." }, { to: SCOPE, rule: "Date the third sample before changing it." }] }] });
  end(pass, 3);
  const active = () => { const held = roleMemoryCollection()!.get(`s:${SCOPE}`); return held?.kind === "scope" ? held.active : []; };
  const part = active().find(key => row(key).rule === "Date the third sample before changing it.")!;
  for (const key of [id(1), part]) keepRuleForOperator(key, at(minutes));
  const { skipped } = await revertCuratorPass(pass.id, at(6));
  expect([...skipped].sort()).toEqual([id(1), part].sort());
  expect(row(id(1))).toMatchObject({ rule: "Inspect the first sample and its date.", state: "active", keptByOperatorAt: at(minutes) });
  expect(row(part)).toMatchObject({ rule: "Date the third sample before changing it.", state: "active", keptByOperatorAt: at(minutes) });
  expect(row(id(2)).rule).toBe(`Inspect the stored sample ${id(2)} before changing it.`);
  expect(active()).toEqual(expect.arrayContaining([id(1), id(2), part]));
});

test("a merge into a rule the owner keeps cannot reword it, and one that leaves its words keeps it theirs", async () => {
  seed(SCOPE, [{ id: id(1), keptByOperatorAt: at(-50) }, { id: id(2) }, { id: id(3) }]);
  report(id(1), -30);
  const pass = start(0), note = "Both ask for the same thing.", words = row(id(1)).rule;
  await read(pass, 1);
  const merge = (rule: string) => ({ merge: [{ into: id(1), from: [id(2)], rule, note }] });
  expect(() => apply(pass, 2, [id(1), id(3)], merge("Inspect any sample before it is changed."))).toThrow(expect.objectContaining({ code: "CURATE_KEPT" }));
  expect(() => apply(pass, 2, [id(1), id(3)], { merge: [{ into: id(1), from: [id(2)], rule: words, why: "Another reason than the one the owner kept.", note }] })).toThrow(expect.objectContaining({ code: "CURATE_KEPT" }));
  expect([row(id(1)).rule, row(id(1)).changedAt, row(id(2)).state, mark(id(1))?.misled]).toEqual([words, at(-60), "active", 1]);
  apply(pass, 3, [id(1), id(3)], { ...merge(words), keep: [{ id: id(1), note: "The report misread the rule." }] });
  expect([row(id(1)).rule, row(id(1)).keptByOperatorAt, row(id(2)).state, mark(id(1)), row(id(1)).check?.decision]).toEqual([words, at(-50), "merged", undefined, "keep"]);
});

test("marks that return every time leave room for a correction and for the scope longest without a review", () => {
  const scopes = Array.from({ length: 10 }, (_, n) => ({ scope: `scope-${n}`, correction: n === 9, last: "" }));
  const seen: string[][] = [], last = new Map<string, string>();
  for (let pass = 1; pass <= 6; pass++) {
    const now = at(pass * 60), before = at(pass * 60 - 1);
    // Five scopes are marked again after every pass, and one gets its first mark in the fourth.
    const batch = reviewBatch(scopes.map((row, n) => ({ ...row, last: last.get(row.scope) ?? "", correction: row.correction && !last.has(row.scope), ...(n < 5 || n === 7 && pass >= 4 ? { markedAt: before } : {}) })));
    expect([batch.length, new Set(batch).size]).toEqual([4, 4]);
    seen.push(batch); for (const scope of batch) last.set(scope, now);
  }
  expect(seen[0]).toContain("scope-9");
  // Every scope has had its turn, the marked ones more than once.
  expect(new Set(seen.flat()).size).toBe(10);
  expect(seen.slice(0, 4).flat()).toEqual(expect.arrayContaining(["scope-5", "scope-6", "scope-8"]));
  // A new mark beats marks that a review left open.
  const open = (scope: string, reviewed: number, marked: number) => ({ scope, correction: false, last: at(reviewed), markedAt: at(marked) });
  expect(reviewBatch([open("old-a", 10, 1), open("old-b", 9, 1), open("new", 20, 21)])[0]).toBe("new");
  // With nothing marked, the order of ordinary work stands.
  expect(reviewBatch(scopes.slice(3).map(row => ({ ...row, correction: false })))).toEqual(["scope-3", "scope-4", "scope-5", "scope-6"]);
});
