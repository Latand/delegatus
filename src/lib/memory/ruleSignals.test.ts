import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Database } from "bun:sqlite";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { orderForLaunch, reviewSignals, ruleSignals } from "./ruleSignals";
import type { LessonRequestRow, RoleMemoryRule, RuleView } from "./roleTypes";
import { ROLLOUT_FILE } from "./rollout";
import { feedbackPage } from "./roleViewQueries";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "role-feedback-"));
const prior = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;
afterAll(() => {
  if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  fs.rmSync(root, { recursive: true, force: true });
});
const { learnedRulesSnapshot, roleMemoryCollection } = await import("./roleStore");
const { recentRuleFeedback } = await import("./roleViewSource");
const project = "signals-project", scope = "role:signals-project:builder";
const at = "2026-11-21T12:00:00.000Z";
const make = (n: number): RoleMemoryRule => ({
  id: "r_" + n.toString(16).padStart(16, "0"), scope, kind: "rule", createdAt: at, changedAt: at,
  rule: "Verify condition " + n + " before the operation.", why: "A previous attempt omitted this check.",
  hints: [], state: "active", curatedAt: at,
  source: { project, pipelineId: "source", stageId: "step", roleId: "builder", attempt: 1, fixRound: false, conversationId: "source" },
});
const [a, b, c, d] = [1, 2, 3, 4].map(make);
const rules = [a, b, c, d];
const hashes = Object.fromEntries(rules.map(r => [r.id, createHash("sha256").update(r.rule).digest("hex")]));
const mark = (taskId: string, patch: Partial<LessonRequestRow> = {}): LessonRequestRow => ({
  kind: "request", project, roleId: "builder", conversationId: "worker", at, pipelineId: taskId, stageId: "step", taskId,
  ruleIds: [], none: "An existing check suffices.", attempt: 1, applied: [a.id, c.id], markHashes: hashes, ...patch,
});

test("one task contributes one joint use, and co-delivery alone contributes nothing", () => {
  const first = mark("one"), retry = mark("one", { attempt: 2, pipelineId: "retry" });
  expect(ruleSignals(rules, [first, retry]).get(a.id)).toMatchObject({ appliedTasks: 1, together: [] });
  expect(ruleSignals(rules, [mark("two", { applied: undefined })]).size).toBe(0);
  const signals = ruleSignals(rules, [first, retry, mark("two")]);
  expect(signals.get(c.id)?.together).toEqual([{ id: a.id, tasks: 2 }]);
  expect(orderForLaunch(rules, signals)).toEqual([a, c, b, d]);
  expect(ruleSignals([a], [first, mark("two")]).get(a.id)?.together).toEqual([]);
  expect(ruleSignals(rules, [first, mark("two"), mark("three", { applied: [], misled: [a.id] })]).get(c.id)?.together).toEqual([]);
});

test("repeated errors take priority without overruling an operator or carrying credit to a rewrite", () => {
  const first = mark("one", { repeated: [d.id] }), next = mark("two", { repeated: [d.id, b.id] });
  const votes = ruleSignals(rules, [first, first, next, mark("legacy", { repeated: [b.id], markHashes: undefined })]);
  expect(votes.get(d.id)?.repeatedTasks).toBe(2);
  expect(votes.get(b.id)?.repeatedTasks).toBe(1);
  const held = { ...a, keptByOperatorAt: at };
  expect(orderForLaunch([b, c, d, held], votes)).toEqual([held, d, b, c]);
  expect(ruleSignals([{ ...d, rule: "A completely different check." }], [first]).size).toBe(0);
  const flagged = ruleSignals(rules, [first, next, mark("three", { misled: [d.id] })]);
  expect(orderForLaunch(rules, flagged)[0].id).toBe(b.id);
});

test("a promoted check brings its strongest companion past unrelated rules, behind other promoted checks", () => {
  const jointly = (task: string) => mark(task, { applied: [c.id, d.id] });
  const signals = ruleSignals(rules, [jointly("one"), jointly("two"),
    mark("three", { applied: [], repeated: [d.id, b.id] }), mark("four", { applied: [], repeated: [d.id] })]);
  expect(orderForLaunch(rules, signals)).toEqual([d, b, c, a]);
});

test("separate pipelines with no stable task id cannot establish two different tasks", () => {
  const usage = [mark("one", { taskId: undefined }), mark("two", { taskId: undefined })];
  expect(ruleSignals(rules, usage).size).toBe(0);
});

test("two attempts on the same task across a project rename have a single vote", () => {
  const current = "project-current";
  expect(persistProjectAliases([{ source: "before-rename", target: current, displayName: "Current" }])).toBe(true);
  roleMemoryCollection(true)!.boundedPatch(3, tx => {
    tx.put(mark("renamed", { project: "before-rename", pipelineId: "old-pipeline" }));
    tx.put(mark("renamed", { project: current, pipelineId: "new-pipeline" }));
  });
  const usage = recentRuleFeedback(current);
  expect(usage).toHaveLength(2);
  expect(ruleSignals(rules, usage).get(a.id)).toMatchObject({ appliedTasks: 1, together: [] });
});

test("a return and a repeat after a curator change flag an abstraction for review", () => {
  const view = (rule: RoleMemoryRule): RuleView => ({ ...rule, fresh: false, roleId: "builder", fixRound: false, stageId: "step", versions: undefined, revisedBy: undefined, operatorWord: undefined });
  const returned = view(a), edited = { ...view(b), revisedBy: { by: "curator" as const, at } };
  const old = { ...returned, id: "old", state: "archived" as const, reason: "budget" as const, changedAt: "2026-11-01T00:00:00Z" };
  const feedback = reviewSignals({ active: [returned, edited], left: [old] }, [mark("one", { repeated: [b.id] })]);
  expect(feedback.get(a.id)).toMatchObject({ returnedFrom: "old", checkAbstraction: true });
  expect(feedback.get(b.id)).toMatchObject({ repeatedTasks: 1, checkAbstraction: true });
  expect(reviewSignals({ active: [returned], left: [{ ...old, reason: "deleted" }] }, []).size).toBe(0);
});

test("actual launches use only the project's evidence and missing feedback indexes keep the original order", () => {
  const store = roleMemoryCollection(true)!;
  store.boundedPatch(16, tx => {
    for (const r of rules) tx.put(r);
    tx.put({ kind: "scope", scope, active: rules.map(r => r.id).reverse(), revision: 1, history: [] });
    tx.put(mark("one", { repeated: [d.id] }));
    tx.put(mark("two"));
    tx.put(mark("three", { project: "another", repeated: [b.id] }));
  });
  expect(recentRuleFeedback(project)).toHaveLength(2);
  const order = () => learnedRulesSnapshot(project, "builder").rules.map(r => r.id);
  expect(order()).toEqual([d.id, a.id, c.id, b.id]);
  const config = path.join(root, ROLLOUT_FILE);
  fs.writeFileSync(config, JSON.stringify({ version: 1, blockTemporary: true, legacySelection: true }));
  expect(recentRuleFeedback(project)).toEqual([]);
  expect(order()).toEqual(rules.map(r => r.id));
  fs.unlinkSync(config);
  expect(order()).toEqual([d.id, a.id, c.id, b.id]);
  const db = new Database(path.join(root, "state.sqlite"));
  try {
    const probe = db.prepare<{ detail: string }, [string, number]>("EXPLAIN QUERY PLAN " + feedbackPage);
    try { expect(probe.all(project, 100).some(r => r.detail.includes("SEARCH state_rows USING INDEX role_view_feedback"))).toBe(true); }
    finally { probe.finalize(); }
    db.run("DROP INDEX role_view_feedback");
    expect(order()).toEqual(rules.map(r => r.id));
  } finally { db.close(); }
});
