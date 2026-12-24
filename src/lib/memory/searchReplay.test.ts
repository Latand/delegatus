import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetProjectAliasesForTests } from "@/lib/projects/aliases";
import * as worktreeRecoveries from "@/lib/projects/worktreeRecoveryStore";
import { MemoryIndex } from "./index";
import { roleMemoryCollection } from "./roleStore";
import type { RoleMemoryRule } from "./roleTypes";
import { memoryQuery, rankMemory } from "./searchRank";
import { REPLAY_PROJECT, replayCases, replayRules, type ReplayCase, type ReplayRule } from "./searchReplay.fixture";

const AT = Date.parse("2026-10-11T00:00:00.000Z");
let dir: string, previous: string | undefined, index: MemoryIndex;
beforeEach(() => {
  resetProjectAliasesForTests();
  previous = process.env.LLV_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-search-replay-"));
  process.env.LLV_STATE_DIR = dir;
  index = new MemoryIndex();
  store(replayRules);
});
afterEach(() => {
  index.close();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
  resetProjectAliasesForTests();
});

const changedAt = (n: number) => new Date(AT + n * 60_000).toISOString();
function store(rules: readonly ReplayRule[]) {
  roleMemoryCollection(true)!.boundedPatch(80, tx => {
    // A scope row that still names a rule that left must not bring it back.
    for (const scope of new Set(rules.map(rule => rule.scope))) tx.put({ kind: "scope", scope, revision: 1, history: [], active: rules.filter(rule => rule.scope === scope).map(rule => rule.id) });
    rules.forEach((rule, n) => tx.put({ kind: "rule", why: "Invented for the replay.", state: "active", hints: [], createdAt: changedAt(n), changedAt: changedAt(n),
      source: { project: REPLAY_PROJECT, pipelineId: "replay", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "replay" }, ...rule } as RoleMemoryRule));
  });
}
const search = async (query: string, limit = 5) => (await index.search({ query, project: REPLAY_PROJECT, limit })).items;

/** The search before ranking: every word inside one entry, newest first. */
function formerSearch(query: string): string[] {
  const terms = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.slice(0, 16) ?? [];
  return replayRules.map((rule, n) => ({ ...rule, n })).filter(rule => !rule.state && !rule.foreign)
    .filter(rule => terms.every(term => rule.rule.toLowerCase().includes(term) || rule.id.includes(term)))
    .sort((a, b) => b.n - a.n).slice(0, 5).map(rule => rule.id);
}
const first = (found: string[], item: ReplayCase) => item.want.length ? found[0] === item.want[0] : !found.length;
const all = (found: string[], item: ReplayCase) => item.want.length ? item.want.every(id => found.includes(id)) : !found.length;

test("the replay set finds the right rule first, and loses nothing the former search found", async () => {
  const score = { former: { first: 0, all: 0 }, now: { first: 0, all: 0 } };
  const missed: string[] = [];
  for (const item of replayCases) {
    const former = formerSearch(item.query), now = (await search(item.query)).map(found => found.id);
    for (const [name, found] of [["former", former], ["now", now]] as const) {
      score[name].first += Number(first(found, item)); score[name].all += Number(all(found, item));
    }
    // One word that several rules hold says nothing about their order.
    if (!all(now, item) || (item.kind !== "short" && !first(now, item))) missed.push(`${item.query} → ${now.join(" ")}`);
    for (const id of former) expect(now, item.query).toContain(id);
    if (item.kind === "inside") expect(now, item.query).toEqual(item.want);
    if (item.kind === "id" || item.kind === "phrase") expect(now[0], item.query).toBe(item.want[0]!);
  }
  console.log(`[search replay] ${replayCases.length} cases: ${JSON.stringify(score)}`);
  expect(missed).toEqual([]);
  expect(score.now.first).toBeGreaterThan(score.former.first);
});

test("a rule that was replaced, archived, or belongs to another project never appears", async () => {
  const hidden = replayRules.filter(rule => rule.state || rule.foreign);
  expect(hidden).toHaveLength(3);
  for (const rule of hidden) for (const query of [rule.id, rule.rule, rule.rule.split(" ").slice(0, 4).join(" ")]) {
    expect((await search(query, 20)).map(found => found.id), query).not.toContain(rule.id);
  }
});

test("an answer names the words it matched and calls a weak match weak", async () => {
  const strong = (await search("humid weather mirror"))[0]!;
  expect(strong).toMatchObject({ match: "strong", missing: [] });
  expect(strong.matched).toHaveLength(3);
  const weak = (await search("printer roller invoice accounting"))[0]!;
  expect(weak).toMatchObject({ match: "weak", matched: ["printer*", "roller*"] });
  expect(weak.missing).toHaveLength(2);
  expect((await search("lens with cold air"))[0]).toMatchObject({ match: "exact" });
  // Shared small words alone are no match.
  expect(await search("what should be done when the and with before")).toEqual([]);
  expect(await search("?!")).toEqual([]);
  // A small word is searched when it is all there is, and is never a strong match.
  for (const found of await search("the", 20)) expect(found.match).toBe("weak");
  expect(await search("what to do with it")).toEqual([]);
});

test("a rarer word outweighs a common one, and more words outweigh fewer", () => {
  const texts = ["common alpha", "common beta", "common gamma", "common delta", "rare epsilon", "common rare"];
  const rank = (query: string) => rankMemory(memoryQuery(query), texts.map((text, n) => ({ id: String(n), text }))).map(({ document }) => document.text);
  expect(rank("common rare")[0]).toBe("common rare");
  expect(rank("common epsilon")[0]).toBe("rare epsilon");
});

test("a word is matched from its start, never inside a longer one", async () => {
  const [ports, lines] = [replayRules.find(rule => rule.rule.includes("unused ports"))!, replayRules.find(rule => rule.rule.includes("guide lines"))!];
  const found = await search("lines or ports", 20);
  expect(found.map(item => item.id).sort()).toEqual([ports.id, lines.id].sort());
  // An apostrophe word keeps its start too.
  const rank = (query: string, ...texts: string[]) => rankMemory(memoryQuery(query), texts.map((text, n) => ({ id: String(n), text }))).map(({ document }) => document.text);
  expect(rank("пам'ять", "Безпам'ятний запис", "Очистіть пам’ять")).toEqual(["Очистіть пам’ять"]);
  // A script written without spaces has no word starts to go by.
  expect(rank("望遠鏡", "大型望遠鏡を拭く")).toHaveLength(1);
});

const numbered = (from: number, scope: string, texts: string[]): ReplayRule[] => texts.map((rule, n) => ({ id: `r_${(from + n).toString(16).padStart(16, "0")}`, scope, rule }));
function storeMany(scope: string, texts: string[]) {
  const rules = numbered(0xb0000, scope, texts);
  roleMemoryCollection(true)!.boundedPatch(1, tx => { tx.put({ kind: "scope", scope, revision: 1, history: [], active: rules.map(rule => rule.id) }); });
  for (let i = 0; i < rules.length; i += 70) roleMemoryCollection(true)!.boundedPatch(70, tx => rules.slice(i, i + 70).forEach((rule, n) => tx.put({ kind: "rule", why: "Invented for the replay.", state: "active", hints: [], createdAt: changedAt(i + n), changedAt: changedAt(i + n),
    source: { project: REPLAY_PROJECT, pipelineId: "replay", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "replay" }, ...rule } as RoleMemoryRule)));
  return rules;
}

test("the only rule that holds a question's words is found in a large store without engine entries", async () => {
  const [greenhouse] = storeMany("role:*:reviewer", ["Seal the greenhouse vents before spraying copper.", ...Array.from({ length: 1900 }, (_, n) => `Paint wall ${n} blue in spring.`)]);
  const question = "greenhouse vents stuck humidity sensor broken fungus tomato";
  for (const query of [question, `${question} blue`]) {
    const found = await search(query);
    expect(found[0], query).toMatchObject({ id: greenhouse!.id, match: "weak" });
    expect(found[0]!.matched, query).toHaveLength(2);
    expect(found[0]!.missing.length, query).toBeGreaterThanOrEqual(6);
  }
  expect(await search("blue invoices payroll database password leaked backup rotation")).toEqual([]);
});

test("a search reads the project aliases as often for many matching rules as for few", async () => {
  const reads = async (query: string) => {
    const spy = spyOn(worktreeRecoveries, "readWorktreeRecoveries");
    try { const found = await search(query, 20); return { found: found.length, reads: spy.mock.calls.length }; }
    finally { spy.mockRestore(); }
  };
  storeMany(`role:${REPLAY_PROJECT}:reviewer`, ["Seal the greenhouse vents.", ...Array.from({ length: 300 }, (_, n) => `Paint wall ${n} blue in spring.`)]);
  const few = await reads("greenhouse"), many = await reads("paint blue spring");
  expect(few.found).toBe(1); expect(many.found).toBe(20);
  expect(few.reads).toBeGreaterThan(0);
  expect(many.reads).toBe(few.reads);
});

test("rules and engine entries share one order, and a word only in the body counts for less", async () => {
  const file = (name: string, text: string) => { const target = path.join(dir, name); fs.writeFileSync(target, text); return target; };
  await index.refresh([
    { path: file("dome.md", "---\nname: Dome shutter wind limits\ndescription: Strong wind and the dome shutter\ntype: feedback\n---\nMeasured at the mast.\n"), engine: "claude", sourceKind: "claude_memory", project: REPLAY_PROJECT },
    { path: file("mast.md", "---\nname: Mast service\ndescription: Yearly service of the mast\ntype: feedback\n---\nThe dome shutter was closed for strong wind.\n"), engine: "claude", sourceKind: "claude_memory", project: REPLAY_PROJECT },
    { path: file("other.md", "---\nname: Dome shutter elsewhere\ndescription: Strong wind at another dome shutter\ntype: feedback\n---\nForeign.\n"), engine: "claude", sourceKind: "claude_memory", project: "replay-orchard" },
  ]);
  expect((await search("wind limits dome shutter", 10))[0]!.title).toBe("Dome shutter wind limits");
  const found = await search("strong wind dome shutter closed", 10), titles = found.map(item => item.title);
  expect(titles).toContain("Dome shutter wind limits");
  expect(titles.indexOf("Mast service")).toBeGreaterThan(titles.indexOf("Dome shutter wind limits"));
  expect(titles).not.toContain("Dome shutter elsewhere");
  expect(found.some(item => item.sourceKind === "role_rule")).toBe(true);
  // Half the words of a rule do not hide an entry that holds them all.
  expect((await search("mast service", 10))[0]!.title).toBe("Mast service");
});

test("a changed or archived rule is searched as it now stands", async () => {
  const target = replayRules[8]!;
  expect((await search("ink cartridges"))[0]!.id).toBe(target.id);
  const held = roleMemoryCollection()!.get(`r:${target.id}`) as RoleMemoryRule;
  roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...held, rule: "Keep toner bottles upright." }); });
  expect(await search("ink cartridges")).toEqual([]);
  expect((await search("toner bottles"))[0]!.id).toBe(target.id);
  roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...held, state: "archived", reason: "deleted" }); });
  expect(await search("toner bottles")).toEqual([]);
});

test("a long pasted text is bounded and still finds its rule", async () => {
  const filler = Array.from({ length: 200 }, (_, n) => `unrelated${n}x`).join(" ");
  const found = await search(`calibration frames exposure season ${filler}`.slice(0, 2000));
  expect((await search(`${filler.slice(0, 1900)} ${replayRules[2]!.id}`))[0]).toMatchObject({ id: replayRules[2]!.id, match: "exact" });
  for (const query of ["# _ ##", "\"", "\"\" OR *", "NEAR(a b)", "-gamma ^x:y"]) expect(await search(query)).toEqual([]);
  for (const item of found) expect(item.matched.length + item.missing.length).toBeLessThanOrEqual(12);
});
