import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_INPUT_SCHEMAS } from "@/lib/mcp/server";
import { closeStateWriterConnections } from "@/lib/state/sqliteStateStore";
import { ruleMarks } from "../ruleMarks";
import { deleteRule, restoreRule, roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import { ruleFactsDatabase } from "../roleViewSource";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { readCuration } from "./read";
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
function report(rule: string, minutes: number) {
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ kind: "request", project: PROJECT, roleId: "builder", pipelineId: `lane-${++reports}`, stageId: "build", attempt: 1,
    conversationId: "conversation_fixture", at: at(-120), usageAt: at(minutes), ruleIds: [], none: "Nothing new.", misled: [rule] }));
}
const mark = (rule: string) => ruleMarks(ruleFactsDatabase(), [rule]).get(rule);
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
    { at: at(2), through: at(-60), pass: pass.id, decision: "keep", why: "The address is an example, and it names nobody." },
    { at: at(2), through: at(-20), pass: pass.id, decision: "reword", why: "Both reports lacked the date." },
    { at: at(2), through: at(-25), pass: pass.id, decision: "remove", why: "Nothing stores that sample now." }]);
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
