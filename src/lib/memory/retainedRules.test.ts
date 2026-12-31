import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { applyCuration, type CurationApply } from "./curation/apply";
import { claimPass, curationCollection } from "./curation/store";
import { memoryProblemSignals, readMemoryProblem } from "./roleProblems";
import { memoryDeliveries } from "./deliveryLedger";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { leaveLessonForSeat } from "./roleStage";
import { deleteRule, joinMovedScopes, learnedRulesSnapshot, projectScope, restoreRule, roleMemoryCollection, type RoleMemoryRefusal } from "./roleStore";
import { activeRoleRuleRows } from "./roleViewSource";
import type { RoleMemoryRule } from "./roleTypes";

const project = "retained-project", scope = projectScope(project);
const at = (day: number) => new Date(Date.UTC(2026, 9, day)).toISOString();
const why = "The previous run gave contradictory answers.";
const seat = { project, conversationId: "fixture-seat" };
const first = "r_0000000000000001", second = "r_0000000000000002", third = "r_0000000000000003";
const strict = "r_0000000000000004", loose = "r_0000000000000005";
let root: string, previous: string | undefined;
beforeEach(() => {
  setSystemTime(new Date(at(2)));
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "retained-instructions-"));
  process.env.LLV_STATE_DIR = root;
  // Even a prior release's explicit opt-in cannot enable new actions here.
  fs.writeFileSync(path.join(root, "role-memory-rollout.json"), JSON.stringify({ version: 1, legacySelection: false, blockTemporary: false }));
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const row = (id: string, rule: string, fields: Partial<RoleMemoryRule> = {}): RoleMemoryRule => ({
  kind: "rule", id, scope, rule, why, state: "active", createdAt: at(1), changedAt: at(1), hints: [],
  source: { origin: "seat", project, roleId: "orchestrator", conversationId: seat.conversationId, fixRound: false },
  ...fields,
});
const save = (rules: RoleMemoryRule[], revision = 1) => roleMemoryCollection(true)!.boundedPatch(20, tx => {
  for (const rule of rules) tx.put(rule);
  tx.put({ kind: "scope", scope, active: rules.filter(r => r.state === "active").map(r => r.id), revision, history: [] });
});
const visible = () => learnedRulesSnapshot(project, "builder").rules.map(r => r.id).sort();
const errorCode = (call: () => unknown) => {
  try { call(); } catch (error) { return (error as RoleMemoryRefusal).code; }
  return "accepted";
};
const one = row(first, "Send the report to the original channel.");
const two = row(second, "Keep the report next to the task.");

test("new lesson actions are closed before any row changes and ordinary rewrite remains available", () => {
  save([one, two]);
  const original = roleMemoryCollection()!.snapshot();
  const lesson = { scope: "project", rule: "Check the reviewed summary before publishing.", why };
  for (const input of [
    { replace: { id: second, replaces: first } }, { lesson: { ...lesson, replaces: first } },
    { lesson: { ...lesson, until: at(3) } }, { rewrite: { id: first, rule: lesson.rule, why }, operatorQuote: "Check the reviewed summary." },
  ]) {
    expect(errorCode(() => leaveLessonForSeat(seat, input))).toMatch(/^(RULE_ACTION_PAUSED|TEMPORARY_RULES_PAUSED)$/);
    expect(roleMemoryCollection()!.snapshot()).toEqual(original);
  }
  expect(leaveLessonForSeat(seat, { rewrite: { id: first, rule: lesson.rule, why } }).left[0].action).toBe("rewrite");
  expect(leaveLessonForSeat(seat, { lesson: { ...lesson, rule: "Use a separate report for the subsequent rehearsal." } }).left[0].state).toBe("active");
});

test("new curator actions cannot open an edit or consume a scope revision", () => {
  save([one, two]);
  const p = claimPass({ project, repoDir: root, now: Date.now() })!;
  const stored = roleMemoryCollection()!.snapshot(), evidence = curationCollection()!.snapshot();
  const cases: Partial<CurationApply>[] = [
    { temporary: [{ id: second, until: at(5), covers: [first], note: why }] },
    { link: [{ ids: [first, second], note: why }] },
    { conflict: [{ ids: [first, second], note: why }] },
    { merge: [{ into: second, from: [first], rule: two.rule, note: why, situations: [{ id: first, text: "report" }, { id: second, text: "task" }] }] },
  ];
  for (const input of cases) {
    const call = () => applyCuration(p, { scopes: [{ scope, revision: 1, order: [first, second] }], ...input });
    expect(errorCode(call)).toMatch(/^(RULE_ACTION_PAUSED|TEMPORARY_RULES_PAUSED)$/);
    expect(roleMemoryCollection()!.snapshot()).toEqual(stored);
    expect(curationCollection()!.snapshot()).toEqual(evidence);
  }
  expect(applyCuration(p, { scopes: [{ scope, revision: 1, order: [first, second] }] }).counts.calls).toBe(1);
});

test("a retained operator question with no stricter member cannot be archived from either side", () => {
  const decision = { at: at(1) };
  save([{ ...one, conflictsWith: [second], operatorWord: decision, problemEpisode: "earlier-question",
    problem: { statement: "Two instructions disagree on publication.", evidence: "Both arrived before the last review." } },
    { ...two, conflictsWith: [first], operatorWord: decision }]);
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  const before = roleMemoryCollection()!.snapshot(), prior = memoryProblemSignals(project, []);
  expect(prior).toHaveLength(1);
  for (const [id, against] of [[first, second], [second, first]]) {
    expect(errorCode(() => applyCuration(pass, {
      scopes: [{ scope, revision: 1, order: [against] }],
      archive: [{ id, reason: "contradicted", against, note: why }],
    }))).toBe("CURATE_CONFLICT");
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(memoryProblemSignals(project, [])).toEqual(prior);
    expect(visible()).toEqual([first, second]);
  }
});

test("retained coverage, pending decisions and earlier frozen starts survive a rename, expiry, restore and stop", async () => {
  save([one]);
  const launch = () => learnedRulesForLaunchProfile({ learnedRules: { project, roleId: "builder" } }, {
    engine: "codex", nativeMemoryEnabled: false, conversationId: "fixture-builder", cwd: root,
    attempt: { pipelineId: "earlier-attempt", stageId: "build", attempt: 1 },
  });
  const frozen = (await launch())!;
  expect(frozen).toContain(one.rule);
  const credit = memoryDeliveries().at(-1)!.delivery.rules;
  const decision = { at: at(1) };
  const held = row(strict, "Wait for the operator to review the summary.", {
    conflictsWith: [loose], holdsOver: [loose], operatorWord: decision, problemEpisode: "pending",
    problem: { statement: "Two instructions disagree on publication.", evidence: "Both arrived before the last review." },
  });
  save([{ ...one, state: "archived", reason: "contradicted", against: second }, { ...two, replaces: [first] },
    row(third, "Send the summary only to the rehearsal lead.", { expiresAt: at(4), covers: [second] }),
    held, row(loose, "Send the summary when its checks pass.", { conflictsWith: [strict], operatorWord: decision })], 2);
  expect(persistProjectAliases([{ source: project, target: "next-project", displayName: "Retained sample" }])).toBe(true);
  joinMovedScopes(at(2));
  const active = async (expected: string) => {
    expect(visible()).toEqual([expected, strict].sort());
    for (const id of [first, second, third, loose, strict]) {
      const found = activeRoleRuleRows({ project: "next-project", terms: [id], limit: 10 }).some(r => r.id === id);
      expect(found).toBe([strict, expected].includes(id));
    }
    const block = (await launch())!;
    expect(block.startsWith(frozen)).toBe(true);
    if (expected !== first) expect(block).toContain(`${first} by ${expected}`);
    else expect(block).not.toContain("Replaced since");
    expect(memoryDeliveries().at(-1)!.delivery.rules).toEqual(credit);
    expect(memoryProblemSignals("next-project", [])).toHaveLength(1);
  };
  await active(third);
  setSystemTime(new Date(at(5)));
  await active(second);
  restoreRule(first, at(5));
  await active(first);
  const before = roleMemoryCollection()!.snapshot(), enabled = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    expect(await launch()).toBeUndefined();
    expect(memoryProblemSignals("next-project", [])).toEqual([]);
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  } finally {
    if (enabled === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = enabled;
  }
  await active(first);
}, 15_000);

test("an existing replacement chain keeps one effective rule across a blocked and a successful restore", () => {
  save([{ ...one, state: "archived", reason: "contradicted", against: second },
    { ...two, state: "archived", reason: "contradicted", against: third, replaces: [first] },
    row(third, "Send the daily report to the project channel.", { replaces: [second] }),
    row(strict, "Share the report with the rehearsal owner only.", { expiresAt: at(4), covers: [third] })]);
  const before = roleMemoryCollection()!.snapshot();
  expect(errorCode(() => restoreRule(first, at(2)))).toBe("RULE_REPLACEMENT_CHAIN");
  expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  expect(visible()).toEqual([strict]);
  setSystemTime(new Date(at(5)));
  restoreRule(first, at(5));
  expect(visible()).toEqual([first]);
  expect(roleMemoryCollection()!.get("r:" + third)).toMatchObject({ state: "archived", against: first });
});

test("a curator can still archive a contradicted lesson without creating a replacement or superseding an operator decision", () => {
  const archive = (id: string, against: string) => ({ id, reason: "contradicted" as const, against, note: why });
  save([one, two, row(loose, "Ask for approval before publishing the summary.", { operatorWord: { at: at(1) } }),
    row(strict, "Wait until the manager signs the summary.", { operatorWord: { at: at(2) } })]);
  const p = claimPass({ project, repoDir: root, now: Date.now() })!;
  const before = roleMemoryCollection()!.snapshot();
  expect(errorCode(() => applyCuration(p, { scopes: [{ scope, revision: 1, order: [first, second, strict] }],
    archive: [archive(loose, strict)] }))).toBe("CURATE_DECISION");
  expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  applyCuration(p, { scopes: [{ scope, revision: 1, order: [second, loose, strict] }], archive: [archive(first, second)] });
  expect(roleMemoryCollection()!.get("r:" + first)).toMatchObject({ state: "archived", against: second });
  expect(roleMemoryCollection()!.get("r:" + second)).not.toHaveProperty("replaces");
  restoreRule(first, at(3));
  expect(visible()).toEqual([first, second, strict, loose].sort());
  expect(roleMemoryCollection()!.get("r:" + first)).toMatchObject({ state: "active", keptByOperatorAt: at(3) });
});

test.each([false, true])("a curator cannot restore the ancestor of a protected instruction through a chain (merged %s)", merged => {
  const rows: RoleMemoryRule[] = [
    { ...one, state: "archived", reason: "contradicted", against: second },
    { ...two, state: "archived", reason: "contradicted", against: third, replaces: [first] },
    row(third, "Use the current channel for the weekly report.", { replaces: [second],
      ...(merged ? { state: "merged" as const, mergedInto: strict } : { operatorWord: { at: at(1) } }) }),
  ];
  if (merged) rows.push(row(strict, "Post the report in the operator's release channel.", {
    operatorWord: { at: at(1) }, mergedFrom: [third], replaces: [second],
  }));
  save(rows);
  const survivor = merged ? strict : third;
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  const before = roleMemoryCollection()!.snapshot();
  expect(errorCode(() => applyCuration(pass, { scopes: [{ scope, revision: 1, order: [first, survivor] }], restore: [first] })))
    .toBe("CURATE_RESTORE");
  expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  expect(visible()).toEqual([survivor]);
});

test("a curator may restore an ordinary one-way archive without disturbing its reference", () => {
  save([{ ...one, state: "archived", reason: "contradicted", against: second }, two]);
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  applyCuration(pass, { scopes: [{ scope, revision: 1, order: [first, second] }], restore: [first] });
  expect(visible()).toEqual([first, second]);
});

test("every curator removal preserves a standing rule under a wider exception", () => {
  save([one, two]);
  const machine = row(third, "Send the report only to the rehearsal channel.", {
    scope: "machine", expiresAt: at(4), covers: [first],
  });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    tx.put(machine);
    tx.put({ kind: "scope", scope: "machine", active: [third], revision: 1, history: [] });
  });
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  const before = roleMemoryCollection()!.snapshot();
  const removals: Partial<CurationApply>[] = [
    ...(["stale", "duplicate", "contradicted", "budget", "task-specific", "no-reader", "in-code", "in-instructions"] as const)
      .map(reason => ({ archive: [{ id: first, reason, against: second, note: why }] })),
    { problem: [{ id: first, statement: "The displayed report count is stale.", evidence: "The saved report has a different count.", note: why }] },
    { move: [{ id: first, to: "machine", note: why }] },
  ];
  for (const edit of removals) {
    const scopes = [{ scope, revision: 1, order: [second] }];
    if (edit.move) scopes.push({ scope: "machine", revision: 1, order: [first, third] });
    expect(errorCode(() => applyCuration(pass, { scopes, ...edit }))).toBe("CURATE_TEMPORARY");
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  }
  expect(visible()).toEqual([second, third]);
  setSystemTime(new Date(at(5)));
  expect(visible()).toEqual([first, second]);
});

test.each([true, false])("ordinary deletion cannot resolve an open question and its instructions are usable (different levels %s)", different => {
  const operatorWord = { at: at(1) };
  const pending = { statement: "Two instructions disagree on publication.", evidence: "Both arrived before the last review." };
  const primary = { ...one, operatorWord, conflictsWith: [second], problem: pending, problemEpisode: "retained" };
  const peer = { ...two, operatorWord, conflictsWith: [first] };
  if (different) {
    save([primary]);
    roleMemoryCollection()!.boundedPatch(2, tx => {
      tx.put({ ...peer, scope: "machine" });
      tx.put({ kind: "scope", scope: "machine", active: [second], revision: 1, history: [] });
    });
  } else save([primary, peer]);
  const before = roleMemoryCollection()!.snapshot(), questions = memoryProblemSignals(project, []);
  expect(questions).toHaveLength(1);
  for (const id of [first, second]) {
    expect(errorCode(() => deleteRule(id, at(2)))).toBe("RULE_CONFLICT_PENDING");
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(memoryProblemSignals(project, [])).toEqual(questions);
    expect(readMemoryProblem(project, questions[0].id)).toMatchObject(pending);
  }
  expect(questions[0].label).not.toMatch(/operatorQuote|replace \{|lesson\.replaces/);
  expect(questions[0].label).toContain("leave the question open");
});
