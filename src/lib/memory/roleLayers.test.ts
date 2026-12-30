import { afterAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ruleLine, scopeChars } from "./roleConsolidate";
import { claimPass } from "./curation/store";
import { readCuration } from "./curation/read";
import { applyCuration } from "./curation/apply";
import { confirmMemoryDelivery, deliveredRuleIds, memoryDeliveries, type MemoryDeliveryReceipt, type MemoryEngineStart } from "./deliveryLedger";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { blockLayout, learnedRulesByteCounter, omissionNoticeBytes, renderLearnedRulesSelection } from "./roleRender";
import { parentReadableFrom, scopeBound } from "./roleScopes";
import { memorySelection, selectedSnapshot } from "./roleSelection";
import { alwaysOn, selectRoleMemory, SHADOW_BLOCK_MAX_BYTES } from "./roleSelect";
import { layeredStore, LAYERED_PROJECT } from "./roleSelectionCorpus.fixture";
import { deleteRule, learnedRulesSnapshot, leaveLessons, recordLessonRequest, revertRule, roleMemoryCollection } from "./roleStore";
import type { RoleMemoryRule, StageRuleSource } from "./roleTypes";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "role-layers-"));
const saved = { state: process.env.LLV_STATE_DIR, config: process.env.XDG_CONFIG_HOME, openrouter: process.env.OPENROUTER_API_KEY, openai: process.env.OPENAI_API_KEY };
const NOW = "2026-12-01T00:00:00.000Z";
const HERE = `role:${LAYERED_PROJECT}:builder`, EVERYWHERE = "role:*:builder", PROJECT_SCOPE = `project:${LAYERED_PROJECT}`;
const source: StageRuleSource = { project: LAYERED_PROJECT, pipelineId: "layers", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "layers-conversation" };
let n = 0;
beforeEach(() => {
  setSystemTime(new Date(NOW));
  process.env.LLV_STATE_DIR = path.join(root, `state-${++n}`);
  process.env.XDG_CONFIG_HOME = path.join(root, `config-${n}`);
  delete process.env.OPENROUTER_API_KEY; delete process.env.OPENAI_API_KEY;
});
afterAll(() => {
  setSystemTime();
  for (const [name, value] of [["LLV_STATE_DIR", saved.state], ["XDG_CONFIG_HOME", saved.config], ["OPENROUTER_API_KEY", saved.openrouter], ["OPENAI_API_KEY", saved.openai]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const ruleId = (index: number) => `r_${index.toString(16).padStart(16, "0")}`;
function rule(index: number, scope: string, extra: Partial<RoleMemoryRule> = {}): RoleMemoryRule {
  return { kind: "rule", id: ruleId(index), scope, rule: `Check condition number ${index} before the next write.`, why: "An earlier synthetic run skipped this check.", state: "active", hints: [], source, createdAt: NOW, changedAt: NOW, curatedAt: NOW, ...extra };
}
function store(rules: RoleMemoryRule[]) {
  const collection = roleMemoryCollection(true)!;
  collection.boundedPatch(4096, tx => {
    for (const row of rules) tx.put(row);
    for (const scope of new Set(rules.map(row => row.scope))) tx.put({ kind: "scope", scope, revision: 1, history: [], active: rules.filter(row => row.scope === scope).map(row => row.id).reverse() });
  });
  return collection;
}
const bytes = (text: string) => Buffer.byteLength(text);
const attempt = (stageId = "build"): MemoryEngineStart => ({ engine: "codex", conversationId: `layers-${stageId}`, cwd: root, home: path.join(root, "home"), nativeMemoryEnabled: false, attempt: { pipelineId: "layers", stageId, attempt: 1 } });
const ruleLines = (block: string) => [...block.matchAll(/^ *- \[(r_[a-f0-9]+)\]/gm)].map(match => match[1]);

test("each kind of scope has its own store target", () => {
  expect([HERE, EVERYWHERE, PROJECT_SCOPE, "machine"].map(scopeBound)).toEqual([20_000, 30_000, 15_000, 15_000]);
});

test("a parent is readable only from scopes whose every reader reads it", () => {
  for (const child of [HERE, EVERYWHERE, PROJECT_SCOPE, "machine"]) expect(parentReadableFrom("machine", child)).toBe(true);
  expect([HERE, EVERYWHERE].map(child => parentReadableFrom(EVERYWHERE, child))).toEqual([true, true]);
  expect([PROJECT_SCOPE, "machine", "role:*:architect", `role:${LAYERED_PROJECT}:architect`].map(child => parentReadableFrom(EVERYWHERE, child))).toEqual([false, false, false, false]);
  expect([HERE, PROJECT_SCOPE].map(parent => parentReadableFrom(parent, HERE))).toEqual([false, false]);
});

test("principles have 3 000 code points of their own beside the operator's rules, best ranked first", () => {
  const kept = Array.from({ length: 10 }, (_, i) => rule(i + 1, HERE, { rule: "k".repeat(254), keptByOperatorAt: NOW }));
  const principles = Array.from({ length: 20 }, (_, i) => rule(i + 100, EVERYWHERE, { rule: "p".repeat(200), layer: "principle" }));
  const always = alwaysOn([...kept, ...principles]);
  for (const row of kept) expect(always).toContain(row.id);
  const carried = principles.filter(row => always.has(row.id));
  expect(carried).toEqual(principles.slice(0, carried.length));
  expect([...carried.map(ruleLine).join("\n")].length).toBeLessThanOrEqual(3_000);
  expect([...principles.slice(0, carried.length + 1).map(ruleLine).join("\n")].length).toBeGreaterThan(3_000);
});

test("a stored principle that is too long or sits in a project scope is selected, never always delivered", () => {
  expect(alwaysOn([
    rule(1, EVERYWHERE, { layer: "principle", rule: "p".repeat(201) }), rule(2, HERE, { layer: "principle" }),
    rule(3, "machine", { layer: "practice" }), rule(4, "machine"),
  ])).toEqual(new Set());
  expect(alwaysOn([rule(5, "machine", { layer: "principle", rule: "p".repeat(200) })])).toEqual(new Set([ruleId(5)]));
});

test("parent principles leave room for every maintainer rule through the final cursor", async () => {
  const scope = `role:${LAYERED_PROJECT}:maintainer`;
  const parents = Array.from({ length: 14 }, (_, i) => rule(i, "machine", {
    layer: "principle", rule: `Підтверджуй власника кожної зміни ${i} перед записом і перевіряй чинність підтвердження після повторного запуску, особливо коли наступний крок залежить від успішного виконання попереднього.`,
  }));
  const local = Array.from({ length: 8 }, (_, i) => rule(i + 100, scope, {
    source: { ...source, roleId: "maintainer" }, rule: `Запис ${i}. ${"Перевіряй результат перед запуском. ".repeat(8)}`.slice(0, 265),
  }));
  expect(scopeChars(parents)).toBe(2_943);
  store([...parents, ...local]);
  const now = Date.parse(NOW);
  const pass = claimPass({ project: LAYERED_PROJECT, repoDir: root, now })!;
  const seen: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await readCuration(pass, scope, cursor, now);
    if (!("rules" in page)) throw Error("expected a scope page");
    expect(bytes(JSON.stringify(page))).toBeLessThanOrEqual(24_000);
    expect(page.rules.length).toBeGreaterThan(0);
    expect(page.principles.length).toBeGreaterThan(0);
    seen.push(...page.rules.map(row => row.id));
    expect(seen.length).toBeLessThanOrEqual(local.length);
    expect(page.reviewComplete).toBe(page.cursor === null);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(local.map(row => row.id));
});

test("a non-pipeline delivery reads promotions and withdrawals at admission", async () => {
  const local = Array.from({ length: 36 }, (_, i) => rule(i, HERE, { rule: `Check ledger record ${i} `.padEnd(226, "x") }));
  const promoted = rule(42, "machine", { rule: "Inspect every telescope before opening observatory windows." });
  store([...local, promoted]);
  const now = Date.parse(NOW);
  const pass = claimPass({ project: LAYERED_PROJECT, repoDir: root, now })!;
  const ledger = await import("./deliveryLedger");
  const record = ledger.recordMemoryDelivery;
  const stub = spyOn(ledger, "recordMemoryDelivery").mockImplementation(async (...args) => {
    applyCuration(pass, { scopes: [{ scope: promoted.scope, revision: 1, order: [promoted.id] }],
      layer: [{ id: promoted.id, layer: "principle" }] }, NOW, { refreshKnownValues: false });
    deleteRule(local[0].id, NOW);
    return record(...args);
  });
  try {
    const profile = { learnedRules: { project: LAYERED_PROJECT, roleId: "builder" } };
    const block = (await learnedRulesForLaunchProfile(profile, { ...attempt(), attempt: undefined }))!;
    const ids = [...local.slice(1), promoted].map(row => row.id);
    expect(stub).toHaveBeenCalledTimes(1);
    expect(ruleLines(block)).toEqual(ids);
    expect(block).toContain(promoted.rule);
    expect(block).not.toContain(local[0].rule);
    expect(blockLayout(block).omitted).toBe(0);
    expect(bytes(block)).toBeLessThanOrEqual(24_000);
    expect(memoryDeliveries()[0].delivery.rules.map(row => row.id)).toEqual(ids);
    expect(memoryDeliveries()[0].delivery.reason).toBe("all-active");
  } finally { stub.mockRestore(); }
});

test("a rule stands under its principle from any level, and alone when the principle is not delivered", () => {
  const principle = rule(1, EVERYWHERE, { layer: "principle" });
  const specific = rule(2, HERE, { layer: "specific", parent: principle.id });
  const practice = rule(3, "machine", { layer: "practice", parent: ruleId(9) });
  const scopes = [{ scope: HERE, rules: [specific] }, { scope: EVERYWHERE, rules: [principle] }, { scope: PROJECT_SCOPE, rules: [] }, { scope: "machine", rules: [practice] }];
  const { block, rules } = renderLearnedRulesSelection(scopes);
  expect(block).toContain(`${ruleLine(principle)}\n  ${ruleLine(specific)}\n`);
  expect(block).toContain(`\n${ruleLine(practice)}\n`);
  expect(ruleLines(block).sort()).toEqual([principle.id, specific.id, practice.id].sort());
  // Metadata keeps each rule under its own scope.
  expect(rules.map(row => row.id)).toEqual([specific.id, principle.id, practice.id]);
  expect(blockLayout(block)).toEqual({ omitted: 0, parents: new Map([[specific.id, principle.id]]) });
  const alone = renderLearnedRulesSelection([scopes[0]]).block;
  expect(alone).toContain(`\n${ruleLine(specific)}\n`);
  expect(alone).not.toContain(`  ${ruleLine(specific)}`);
});

test("parent links that form a loop still print every rule once", () => {
  const a = rule(1, EVERYWHERE, { layer: "principle", parent: ruleId(2) }), b = rule(2, EVERYWHERE, { layer: "principle", parent: ruleId(1) }), self = rule(3, "machine", { layer: "principle", parent: ruleId(3) });
  expect(ruleLines(renderLearnedRulesSelection([{ scope: EVERYWHERE, rules: [a, b] }, { scope: "machine", rules: [self] }]).block)).toEqual([a.id, b.id, self.id]);
});

test("the running size never falls below the rendered size while linked rules are added in any order", async () => {
  const principles = [rule(1, EVERYWHERE, { layer: "principle" }), rule(2, "machine", { layer: "principle" })];
  const linked = Array.from({ length: 24 }, (_, i) => rule(i + 10, [HERE, EVERYWHERE, PROJECT_SCOPE, "machine"][i % 4], { layer: "practice", parent: principles[i % 4 === 2 ? 1 : i % 2].id }));
  const all = [...linked, ...principles];
  const scopes = [HERE, EVERYWHERE, PROJECT_SCOPE, "machine"].map(scope => ({ scope, rules: all.filter(row => row.scope === scope) }));
  for (const initial of [[], [linked[0].id, linked[5].id], [principles[0].id]]) {
    const ids = new Set<string>(initial);
    const counter = await learnedRulesByteCounter(scopes, ids, undefined, omissionNoticeBytes);
    for (const row of all) {
      counter.add(row.id, Infinity); ids.add(row.id);
      const rendered = renderLearnedRulesSelection(scopes.map(entry => ({ ...entry, rules: entry.rules.filter(item => ids.has(item.id)) })), Infinity, {}, undefined, all);
      expect(counter.bytes).toBeGreaterThanOrEqual(bytes(rendered.block));
    }
  }
});

test("a cut takes curated rules, then rules the operator kept, then unread lessons oldest first", () => {
  const at = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const text = (index: number) => `Condition ${index}: ${"c".repeat(270)}`;
  const curated = [1, 2, 3, 4].map(i => rule(i, HERE, { rule: text(i) }));
  const kept = [5, 6].map(i => rule(i, HERE, { rule: text(i), keptByOperatorAt: NOW }));
  const unread = [7, 8, 9].map(i => rule(i, i === 8 ? "machine" : HERE, { rule: text(i), curatedAt: undefined, changedAt: at(i) }));
  const scopes = [{ scope: HERE, rules: [...kept, ...curated, unread[2], unread[0]] }, { scope: "machine", rules: [unread[1]] }];
  const order: string[] = [];
  let held = renderLearnedRulesSelection(scopes);
  while (held.rules.length) {
    const before = held.rules;
    let limit = bytes(held.block);
    // The notice adds bytes on the first cut, so step down until exactly one more rule leaves.
    while (held.rules.length === before.length) {
      limit -= 50;
      try { held = renderLearnedRulesSelection(scopes, limit); } catch { held = { block: "", rules: [] }; }
    }
    // One step can take two rules of a scope: the lower-ranked one, later in the scope, left first.
    order.push(...before.filter(row => !held.rules.includes(row)).map(row => row.id).reverse());
  }
  expect(order).toEqual([4, 3, 2, 1, 6, 5, 7, 8, 9].map(ruleId));
});

test.each(["a", "ж", "界", "😀"])("a first attempt receives the complete %s store and freezes it across engines", async character => {
  const rules = layeredStore(character);
  store(rules);
  const profile = { learnedRules: { project: LAYERED_PROJECT, roleId: "builder" } };
  const block = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  expect(bytes(block)).toBeGreaterThan(24_000);
  expect(blockLayout(block).omitted).toBe(0);
  expect(ruleLines(block).sort()).toEqual(rules.map(row => row.id).sort());
  expect(memorySelection(attempt().attempt!)?.block).toBe(block);
  expect(memoryDeliveries()[0].delivery.rules.map(row => row.id).sort()).toEqual(ruleLines(block).sort());
  expect(await learnedRulesForLaunchProfile(profile, { ...attempt(), engine: "claude" })).toBe(block);
  const removed = rules.at(-1)!;
  deleteRule(removed.id);
  const resumed = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  expect(ruleLines(resumed).sort()).toEqual(rules.filter(row => row !== removed).map(row => row.id).sort());
  expect(blockLayout(resumed).omitted).toBe(0);
});

test.each(["builder", "orchestrator", "maintainer", "legatus", "architect"])("an independent start as %s reads every active rule it may read", async roleId => {
  const rules = layeredStore("ж", roleId);
  const other = rule(9950, "role:elsewhere:" + roleId);
  const retired = rule(9951, "machine", { state: "archived", reason: "stale" });
  const prior = rule(9952, "machine", { versionOf: rules[0].id });
  store([...rules, other, retired, prior]);
  const marker = { project: LAYERED_PROJECT, roleId };
  const start = { ...attempt(), attempt: undefined };
  const block = (await learnedRulesForLaunchProfile({ learnedRules: marker, title: "Irrelevant subject" }, start))!;
  expect(ruleLines(block).sort()).toEqual(rules.map(row => row.id).sort());
  expect(blockLayout(block).omitted).toBe(0);
  expect(block).not.toContain(other.id);
  expect(memoryDeliveries()[0].delivery.reason).toBe("all-active");
  expect(memoryDeliveries()[0].delivery.rules).toHaveLength(rules.length);
  expect(await learnedRulesForLaunchProfile({ learnedRules: marker, cleanMemory: true }, start)).toBeUndefined();
});

test.each(["reviewer", "verifier", "curator", "issue-reporter"])("the full store never opens automatic memory for %s", async roleId => {
  store(layeredStore("ж", roleId));
  const marker = { project: LAYERED_PROJECT, roleId };
  expect(await learnedRulesForLaunchProfile({ learnedRules: marker }, attempt())).toBeUndefined();
  expect(await learnedRulesForLaunchProfile({ learnedRules: marker }, { ...attempt(), attempt: undefined })).toBeUndefined();
  expect(memoryDeliveries().every(row => row.delivery.rules.length === 0)).toBe(true);
});

test("a selection that never ran still delivers within the maximum and reports the rest", async () => {
  const rules = layeredStore("ж");
  store(rules);
  const snapshot = learnedRulesSnapshot(LAYERED_PROJECT, "builder");
  const failed = await selectRoleMemory(snapshot.candidates, "ledger", { apiKey: null, timeoutMs: 0 });
  expect(failed.selector).toBe("whole");
  const projected = selectedSnapshot(snapshot, failed);
  expect(bytes(projected.block)).toBeLessThanOrEqual(SHADOW_BLOCK_MAX_BYTES);
  expect(bytes(selectedSnapshot(snapshot, failed, "operator", 20_000).block)).toBeLessThanOrEqual(20_000);
  for (const row of rules.filter(row => row.layer === "principle")) expect(projected.rules.map(item => item.id)).toContain(row.id);
  expect(blockLayout(projected.block).omitted).toBe(rules.length - projected.rules.length);
});

test("the bounded renderer still points to searchable rules omitted by a limited reader", async () => {
  const rules = layeredStore("a");
  store(rules);
  const snapshot = learnedRulesSnapshot(LAYERED_PROJECT, "builder");
  const block = selectedSnapshot(snapshot, { selector: "whole", shadowIds: [], scores: [] }).block;
  const delivered = new Set(ruleLines(block));
  const left = rules.find(row => !delivered.has(row.id) && row.scope === HERE)!;
  const project = /with search_memory: project (\S+), kind instruction/.exec(block)![1];
  const { MemoryIndex } = await import("./index");
  const index = new MemoryIndex();
  try {
    for (const query of [left.id, `marker${rules.indexOf(left)}`]) {
      const result = await index.search({ project, query, kind: "instruction" });
      expect(result.items[0]).toMatchObject({ id: left.id, summary: left.rule });
    }
  } finally { index.close(); }
});

test("a resumed start keeps its nesting and count after a pass relabels rules, and a deletion removes only its line", async () => {
  const principle = rule(1, EVERYWHERE, { layer: "principle" });
  const specific = rule(2, HERE, { layer: "specific", parent: principle.id }), other = rule(3, HERE, { layer: "practice" });
  const filler = Array.from({ length: 60 }, (_, i) => rule(i + 100, PROJECT_SCOPE, { rule: `Filler ${i} ${"f".repeat(280)}` }));
  const collection = store([principle, specific, other, ...filler]);
  const profile = { learnedRules: { project: LAYERED_PROJECT, roleId: "builder" } };
  const { roleSelectionCollection, prepareRoleSelection, selectionCandidate } = await import("./roleSelection");
  await prepareRoleSelection();
  const snapshot = learnedRulesSnapshot(LAYERED_PROJECT, "builder");
  const chosen = selectedSnapshot(snapshot, { selector: "bm25", shadowIds: [principle, specific, other, ...filler.slice(0, 5)].map(row => row.id), scores: [] });
  const selections = roleSelectionCollection()!;
  try { selections.boundedPatch(2, tx => tx.put({ ...selectionCandidate(attempt().attempt!, snapshot), mode: "bm25", selector: "bm25", reason: "bm25", block: chosen.block, entries: chosen.entries })); }
  finally { selections.close(); }
  expect(blockLayout(chosen.block)).toEqual({ omitted: 55, parents: new Map([[specific.id, principle.id]]) });
  collection.boundedPatch(8, tx => {
    tx.put({ ...principle, layer: "practice" }); tx.put({ ...other, parent: principle.id }); tx.put({ ...specific, parent: undefined });
  });
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toBe(chosen.block);
  deleteRule(other.id);
  let receipt: MemoryDeliveryReceipt | undefined;
  const after = (await learnedRulesForLaunchProfile(profile, attempt(), prepared => { receipt = prepared; }))!;
  await confirmMemoryDelivery(receipt);
  // Its own section now only holds the rule nested elsewhere, and says so.
  expect(after).toBe(chosen.block.replace(ruleLine(other), "- each stands under the principle it serves, in another section").replace("3 role", "2 role"));
  expect(memorySelection(attempt().attempt!)!.removed.map(row => row.id)).toEqual([other.id]);
  const delivered = deliveredRuleIds(attempt().attempt!, "layers-build");
  expect([delivered.has(specific.id), delivered.has(other.id)]).toEqual([true, false]);
});

test("resizing a frozen fallback keeps prior omissions and counts the extra cut when a section grows", async () => {
  const principle = rule(1, "machine", { layer: "principle", rule: "Check the ledger before changing the status." });
  const child = rule(2, PROJECT_SCOPE, { layer: "specific", parent: principle.id, rule: "Inspect every timestamp before applying a change." });
  const short = rule(3, PROJECT_SCOPE, { rule: "Verify receipt dates." });
  // Leave two bytes free. Removing the short line introduces a longer placeholder
  // because the remaining project rule is nested in the machine section.
  const filler = Array.from({ length: 32 }, (_, i) => rule(i + 4, EVERYWHERE, { rule: i < 4
    ? `Check the ledger for record ${i} `.padEnd(100, "x")
    : `Check the ledger for record ${i} ${"界".repeat(262)}` }));
  const all = [principle, child, short, ...filler];
  // Size the synthetic payload against the actual headings and dates.
  const measure = () => bytes(renderLearnedRulesSelection(
    [HERE, EVERYWHERE, PROJECT_SCOPE, "machine"].map(scope => ({ scope, rules: all.slice(0, -2).filter(row => row.scope === scope) })),
    Infinity, {}, undefined, all,
  ).block);
  for (const row of filler.slice(0, 4)) {
    const delta = Math.max(32 - row.rule.length, Math.min(300 - row.rule.length, 23_998 - measure()));
    row.rule = row.rule.slice(0, row.rule.length + delta).padEnd(row.rule.length + delta, "x");
  }
  expect(measure()).toBe(23_998);
  store(all);
  const { prepareRoleSelection, selectionCandidate, frozenSelection } = await import("./roleSelection");
  await prepareRoleSelection();
  const snapshot = learnedRulesSnapshot(LAYERED_PROJECT, "builder");
  const failed = await selectRoleMemory(snapshot.candidates, "ledger", { localOnly: true, timeoutMs: 0 });
  expect(failed).toMatchObject({ selector: "whole", reason: "selector-timeout" });
  const projected = selectedSnapshot(snapshot, failed);
  const start = attempt(), profile = { learnedRules: { project: LAYERED_PROJECT, roleId: "builder" } };
  const before = frozenSelection({ ...selectionCandidate(start.attempt!, snapshot), ...failed,
    block: projected.block, entries: projected.entries }, snapshot);
  expect(bytes(before.block)).toBe(23_998);
  expect(blockLayout(before.block).omitted).toBe(2);

  deleteRule(short.id, NOW);
  const after = (await learnedRulesForLaunchProfile(profile, start))!;
  const delivered = ruleLines(after).sort();
  expect(bytes(after)).toBeLessThanOrEqual(24_000);
  expect(after.match(/^Left out of this block:/gm)).toHaveLength(1);
  expect(after).toContain("search_memory");
  expect(delivered).toHaveLength(31);
  expect(delivered).not.toContain(short.id);
  expect(blockLayout(after)).toEqual({ omitted: all.length - 1 - delivered.length, parents: new Map([[child.id, principle.id]]) });
  expect(memorySelection(start.attempt!)!.entries.map(([, id]) => id).sort()).toEqual(delivered);
  expect(memoryDeliveries()[0].delivery.rules.map(row => row.id).sort()).toEqual(delivered);
  expect(await learnedRulesForLaunchProfile(profile, start)).toBe(after);
  const { MemoryIndex } = await import("./index");
  const index = new MemoryIndex();
  try {
    for (const { id } of filler.filter(row => !delivered.includes(row.id))) {
      const result = await index.search({ project: LAYERED_PROJECT, query: id, kind: "instruction" });
      expect(result.items[0]?.id).toBe(id);
    }
  } finally { index.close(); }
});

test("an agent's new wording of a principle leaves the always-on set until a pass, and a revert returns it", () => {
  const principle = rule(1, "machine", { layer: "principle" }), practice = rule(2, HERE, { layer: "practice", parent: principle.id });
  const collection = store([principle, practice]);
  const rewrite = (id: string, stageId: string) => {
    recordLessonRequest({ pipelineId: "layers", stageId, attempt: 1, project: LAYERED_PROJECT, roleId: "builder", conversationId: "layers-conversation", at: NOW });
    leaveLessons({ request: { pipelineId: "layers", stageId, attempt: 1 }, source: { ...source, stageId }, lessons: [], none: null, now: NOW,
      rewrite: { id, rule: "Check both the condition and its owner before the next write.", why: "The earlier wording left the owner out." } });
    return collection.get(`r:${id}`) as RoleMemoryRule;
  };
  const rewritten = rewrite(principle.id, "one");
  expect(rewritten.layer).toBeUndefined();
  expect(alwaysOn([rewritten])).toEqual(new Set());
  const practiceEdit = rewrite(practice.id, "two");
  expect(practiceEdit).toMatchObject({ layer: "practice", parent: principle.id });
  const restored = revertRule(rewritten.versions![0], NOW);
  expect(restored).toMatchObject({ rule: principle.rule, layer: "principle" });
  expect(alwaysOn([restored])).toContain(principle.id);
  const agent = revertRule(restored.versions!.at(-1)!, NOW);
  expect(agent.rule).toBe(rewritten.rule);
  expect(agent.layer).toBeUndefined();
  expect(alwaysOn([agent])).toEqual(new Set());
  expect(revertRule(practiceEdit.versions![0], NOW).parent).toBeUndefined();
  revertRule(rewritten.versions![0], NOW);
  expect(revertRule(practiceEdit.versions![0], NOW).parent).toBe(principle.id);
});

test("a full version 1 store reopens with every line and membership unchanged after a full start", async () => {
  const scopes = [HERE, EVERYWHERE, PROJECT_SCOPE, "machine"];
  const rules = scopes.flatMap((scope, i) => Array.from({ length: 46 }, (_, j) =>
    rule(i * 100 + j, scope, { rule: `Condition ${j} ${"界".repeat(280)}` })));
  const collection = store(rules);
  const before = collection.snapshot();
  const revision = collection.revision();
  // Reopen the store in a fresh process, with no inherited in-memory rows.
  const child = Bun.spawn([process.execPath, "-e", `
    import { learnedRulesForLaunchProfile } from ${JSON.stringify(path.join(import.meta.dir, "roleLaunch.ts"))};
    import { learnedRulesSnapshot } from ${JSON.stringify(path.join(import.meta.dir, "roleStore.ts"))};
    const project = ${JSON.stringify(LAYERED_PROJECT)};
    const block = await learnedRulesForLaunchProfile({ learnedRules: { project, roleId: "builder" } });
    if (!block || block !== learnedRulesSnapshot(project, "builder").block || block.includes("Left out of this block:")) throw Error("incomplete delivery");
    console.log(JSON.stringify(learnedRulesSnapshot(project, "builder").candidates.flatMap(scope => scope.rules)));
  `], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, error).toBe(0);
    expect((JSON.parse(output) as RoleMemoryRule[]).sort((a, b) => a.id.localeCompare(b.id))).toEqual(rules.map(row => ({ ...row, wordAt: row.createdAt })));
    expect(collection.revision()).toBe(revision);
    expect(collection.snapshot()).toEqual(before);
  } finally { clearTimeout(timer); }
});

test("four-byte operator rules leave room for every principle within its allocation", () => {
  const kept = Array.from({ length: 10 }, (_, i) => rule(i + 1, HERE, { rule: "😀".repeat(252), keptByOperatorAt: NOW }));
  const principles = Array.from({ length: 13 }, (_, i) => rule(i + 100, EVERYWHERE, { rule: "😀".repeat(190), layer: "principle" }));
  const protectedIds = alwaysOn([...kept, ...principles]);
  for (const row of principles) expect(protectedIds).toContain(row.id);
});
