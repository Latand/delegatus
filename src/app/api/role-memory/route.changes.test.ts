import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { applyCuration, revertCuratorPass } from "@/lib/memory/curation/apply";
import { claimPass, curationCollection, patchPass, type CuratorPass } from "@/lib/memory/curation/store";
import type { PanelChange, PanelChangeEntry, PanelRun } from "@/lib/memory/ruleChanges";
import { CHANGE_ROWS } from "@/lib/memory/ruleChanges";
import { RULE_LIST_ROWS, type PanelRuleList } from "@/lib/memory/rulePanelLists";
import type { PanelLocatedRule, PanelPage, RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import { deleteRule, leaveLessons, recordLessonRequest, restoreRule, revertRule, roleMemoryCollection } from "@/lib/memory/roleStore";
import type { RoleMemoryRule, RoleMemoryScopeRow, ScopeHistoryEntry } from "@/lib/memory/roleTypes";
import { ruleUsageCounts } from "@/lib/memory/roleViewSource";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { GET } from "./route";

/* The learned rules window over a whole project: the list by date with search,
   the feed of changes, one curator run, and the numbers above them. */

const PROJECT = "window-project", ALIAS = "window-before-rename", FOREIGN = `${PROJECT}:other`;
const SCOPE = `role:${PROJECT}:builder`, OTHER = `role:${PROJECT}:architect`, OLD_SCOPE = `role:${ALIAS}:builder`, FOREIGN_SCOPE = `role:${FOREIGN}:builder`;
const DAY = 24 * 60 * 60_000;
const START = Date.now();
const ago = (days: number, ms = 0) => new Date(START - days * DAY + ms).toISOString();
const id = (n: number) => `r_${n.toString(16).padStart(16, "0")}`;
const passId = (n: number) => `curate_${n.toString(16).padStart(24, "0")}`;
const previous = process.env.LLV_STATE_DIR;
let root: string;
beforeEach(() => {
  resetProjectAliasesForTests();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rules-window-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(() => {
  closeStateWriterConnections();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
  resetProjectAliasesForTests();
});

const rule = (n: number, extra: Partial<RoleMemoryRule> = {}): RoleMemoryRule => ({ kind: "rule", id: id(n), scope: SCOPE, rule: `Read record ${n} before changing it.`,
  why: "A change was once made unseen.", hints: [], state: "active", createdAt: ago(30, n), changedAt: ago(30, n), ...extra,
  source: { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture", ...extra.source } as RoleMemoryRule["source"] });
const entry = (revision: number, at: string, extra: Partial<ScopeHistoryEntry>): ScopeHistoryEntry => ({ revision, at, by: "agent", added: [], merged: [], archived: [], ...extra });
const level = (scope: string, active: string[], history: ScopeHistoryEntry[] = []): RoleMemoryScopeRow => ({ kind: "scope", scope, revision: history.length + 1, active, history });
const pass = (n: number, extra: Partial<CuratorPass> = {}): CuratorPass => ({ kind: "pass", project: PROJECT, id: passId(n), state: "succeeded", claimedAt: ago(1), endedAt: ago(1), failure: null,
  counts: { calls: 1, changed: 1, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 }, repoDir: null, scopes: [SCOPE], clientAttemptId: "fixture",
  conversationId: null, launchId: null, transcriptPath: null, launchedAt: null, ...extra });
function put(...rows: (RoleMemoryRule | RoleMemoryScopeRow | Record<string, unknown>)[]) {
  for (let start = 0; start < rows.length; start += 500) roleMemoryCollection(true)!.boundedPatch(1000, tx => { for (const row of rows.slice(start, start + 500)) tx.put(row as RoleMemoryRule); });
}
const report = (n: number, extra: Record<string, unknown>) => ({ kind: "request", project: PROJECT, roleId: "builder", pipelineId: `lane-${n}`, stageId: "build", attempt: 1,
  conversationId: "conversation_fixture", at: ago(3), ruleIds: [], none: "Nothing new.", ...extra });

const get = (panel: string, params: Record<string, string> = {}, project = PROJECT) =>
  GET(new NextRequest(`http://localhost/api/role-memory?${new URLSearchParams({ project, panel, ...params })}`, { headers: { host: "localhost" } }));
async function read<T>(panel: string, params: Record<string, string> = {}, project = PROJECT) {
  const response = await get(panel, params, project);
  expect(response.status).toBe(200);
  return await response.json() as T;
}
async function all<T>(panel: string, params: Record<string, string> = {}, project = PROJECT, limit = 60) {
  const items: T[] = [], sizes: number[] = [];
  for (let cursor = "", turn = 0; turn < limit; turn++) {
    const page = await read<PanelPage<T>>(panel, { ...params, ...(cursor ? { cursor } : {}) }, project);
    items.push(...page.items); sizes.push(page.items.length);
    if (!page.next) return { items, sizes };
    cursor = page.next;
  }
  throw new Error("the pages did not end");
}
const ids = (page: { items: PanelLocatedRule[] }) => page.items.map(item => item.rule.id);
const told = (items: PanelChangeEntry[]) => items.map(item => item.kind === "run" ? `run ${item.run.id}` : `${item.change.did} ${item.change.id} ${item.change.by}`);

test("the rules of all levels come by creation date in bounded pages, whole or narrowed to a level and a week", async () => {
  const active = Array.from({ length: 70 }, (_, index) => rule(index + 1, { scope: index % 3 ? SCOPE : OTHER, createdAt: ago(40 - Math.floor(index / 2)) }));
  put(...active, level(SCOPE, active.filter(row => row.scope === SCOPE).map(row => row.id)), level(OTHER, active.filter(row => row.scope === OTHER).map(row => row.id)),
    rule(500, { scope: FOREIGN_SCOPE }), level(FOREIGN_SCOPE, [id(500)]),
    rule(80, { createdAt: ago(20), changedAt: ago(1), versions: [id(81)] }),
    rule(81, { createdAt: ago(20), changedAt: ago(2), versionOf: id(80), state: "archived", reason: "rewritten", rule: "Read a record." }));
  const oldest = await all<PanelLocatedRule>("rules");
  // Equal dates fall back to the id, so no rule is lost or repeated at a page's end.
  const expected = [...active, rule(80, { createdAt: ago(20) })].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(row => row.id);
  expect(ids(oldest)).toEqual(expected);
  expect(Math.max(...oldest.sizes)).toBe(32);
  expect(ids(await all<PanelLocatedRule>("rules", { order: "newest" }))).toEqual([...expected].reverse());
  const one = await all<PanelLocatedRule>("rules", { target: OTHER });
  expect(new Set(one.items.map(item => item.scope))).toEqual(new Set([OTHER]));
  expect(one.items).toHaveLength(24);
  expect(ids(await read<PanelRuleList>("rules", { only: "new" }))).toEqual(active.filter(row => row.createdAt > ago(7)).map(row => row.id));
  // A change that is not a rewording leaves the rule out of "reworded".
  put({ ...active[0]!, changedAt: ago(0, -60_000), curatedAt: ago(0, -60_000) });
  expect(ids(await read<PanelRuleList>("rules", { only: "reworded" }))).toEqual([id(80)]);
});

test("search reads rules in use and removed ones, and looks at a bounded number of them in one read", async () => {
  const count = RULE_LIST_ROWS + 40;
  put(...Array.from({ length: count }, (_, index) => rule(index + 1, { state: "archived", reason: "deleted", changedAt: ago(10, index), ...(index === 0 || index === count - 1 ? { why: "The ＮＥＥＤＬＥ was Lost here." } : {}) })),
    rule(5000, { rule: "Keep the lost needle in its case." }), level(SCOPE, [id(5000)]), rule(5001, { scope: FOREIGN_SCOPE, rule: "A lost needle of another project." }));
  expect(ids(await read<PanelRuleList>("rules", { q: "NEEDLE  lost" }))).toEqual([id(5000)]);
  const first = await read<PanelRuleList>("rules", { list: "removed", q: "needle lost" });
  expect([ids(first), first.matches, first.complete, typeof first.next]).toEqual([[id(count)], 1, false, "string"]);
  const rest = await read<PanelRuleList>("rules", { list: "removed", q: "needle lost", cursor: first.next! });
  expect([ids(rest), rest.matches, rest.complete, rest.next]).toEqual([[id(1)], 1, true, null]);
  expect(first.items[0]!.rule.removed).toEqual({ at: ago(10, count - 1), by: "operator" });
  expect(ids(await read<PanelRuleList>("rules", { q: id(5000).slice(0, 16) }))).toEqual([id(5000)]);
  expect((await read<PanelRuleList>("rules", { q: "nothing says this" })).items).toEqual([]);
  // A full page still says how many more there are.
  const many = await read<PanelRuleList>("rules", { list: "removed", q: "read record" });
  expect([many.items.length, many.matches, many.complete]).toEqual([32, RULE_LIST_ROWS, false]);
  const named = Array.from({ length: count }, (_, index) => index + 1).filter(n => `${n} ${id(n)}`.includes("15")).map(id).reverse();
  expect(ids(await all<PanelLocatedRule>("rules", { list: "removed", q: "read record 15" }))).toEqual(named);
  // A cursor belongs to the question it was given for.
  expect((await get("rules", { list: "removed", q: "needle", cursor: first.next! })).status).toBe(400);
});

test("unknown options, foreign levels and long questions are refused", async () => {
  put(rule(1), level(SCOPE, [id(1)]));
  for (const params of [{ list: "all" }, { order: "left" }, { only: "old" }, { list: "removed", only: "new" }, { q: "x".repeat(201) }, { target: FOREIGN_SCOPE }, { cursor: "AAAA" }] as Record<string, string>[]) {
    expect((await get("rules", params)).status).toBe(400);
  }
  expect((await get("changes", { only: "moved" })).status).toBe(400);
  expect((await get("changes", { target: SCOPE })).status).toBe(400);
  expect((await get("run", { target: id(1) })).status).toBe(400);
  expect(await read<PanelPage<PanelChange>>("run", { target: passId(1) })).toEqual({ items: [], count: 0, next: null } as never);
});

test("a rule says how often it was applied and misled and when, and the first page counts the week", async () => {
  put(rule(1, { hints: ["email_address"] }), rule(2, { createdAt: ago(2) }), rule(3, { state: "archived", reason: "budget", changedAt: ago(1), departures: [{ at: ago(1), reason: "budget", curated: true }] }),
    rule(4, { state: "archived", reason: "deleted", changedAt: ago(20) }), rule(5, { state: "merged", reason: "duplicate", mergedInto: id(1), createdAt: ago(1), changedAt: ago(1), mergedAt: ago(1) }),
    rule(6, { scope: FOREIGN_SCOPE, createdAt: ago(1), hints: ["email_address"] }), level(SCOPE, [id(1), id(2)]), level(FOREIGN_SCOPE, [id(6)]),
    report(1, { applied: [id(1), id(2)], usageAt: ago(2) }), report(2, { applied: [id(1)], misled: [id(2)], usageAt: ago(1) }), report(3, { applied: [id(1)], at: ago(9) }));
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "project", project: PROJECT, current: null, lastClaimAt: ago(0, -60_000), lastAt: null, passes: [] }));
  const overview = await read<RoleMemoryPanelView>("overview");
  expect(overview.numbers).toMatchObject({ added: 1, reworded: 0, removed: 1, removedInAll: 2, marked: 2 });
  expect(overview.numbers!.levels).toEqual({ [SCOPE]: { added: 1, reworded: 0, marked: 2 } });
  expect(Date.parse(overview.numbers!.since)).toBeGreaterThanOrEqual(START - 7 * DAY);
  expect(overview.curation).toMatchObject({ running: false, nextAt: new Date(START - 60_000 + 6 * 60 * 60_000).toISOString() });
  const [first, second] = (await read<PanelRuleList>("rules")).items.map(item => item.rule);
  expect(first).toMatchObject({ applied: { count: 3, at: ago(1) }, mark: { reasons: ["private"] } });
  expect(second).toMatchObject({ applied: { count: 1, at: ago(2) }, misled: { count: 1, at: ago(1) }, mark: { reasons: ["misled"], misled: 1 } });
  expect(ruleUsageCounts([id(1), id(2)])).toEqual({ [id(1)]: { applied: 3, misled: 0 }, [id(2)]: { applied: 1, misled: 1 } });
  expect(ids(await read<PanelRuleList>("rules", { only: "marked" }))).toEqual([id(1), id(2)]);
  const removed = await read<PanelRuleList>("rules", { list: "removed" });
  expect(removed.items.map(item => [item.rule.id, item.rule.removed?.by])).toEqual([[id(3), "server"], [id(4), "operator"]]);
  // The other reads of a rule carry the same facts.
  for (const page of [await read<PanelPage<PanelLocatedRule["rule"]>>("active", { target: SCOPE }), { items: (await read<PanelPage<PanelLocatedRule>>("rule", { target: id(2) })).items.map(item => item.rule) }]) {
    expect(page.items.find(item => item.id === id(2))).toMatchObject({ misled: { count: 1 }, mark: { reasons: ["misled"] } });
  }
});

test("the feed tells additions, rewordings, removals and one entry per run, as the real writers leave them", async () => {
  let turn = 0;
  const why = "An earlier change was accepted without this observation.";
  const leave = (text: string, rewrite?: string) => {
    const from = { project: PROJECT, pipelineId: `lane-${++turn}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: `conversation_${turn}` };
    recordLessonRequest({ ...from, at: ago(5, turn) });
    return leaveLessons({ request: from, source: from, none: null, now: ago(5, turn), lessons: rewrite ? [] : [{ scope: "role", rule: text, why }],
      ...(rewrite ? { rewrite: { id: rewrite, rule: text, why } } : {}) }).left[0]!;
  };
  const texts = ["Open the recorded sample before comparing its totals.", "Read the saved receipt before replaying an acknowledgement.", "Name the measured revision beside every reported duration.",
    "Close the temporary browser when the last frame is written.", "Check the calendar zone before grouping events by day.", "Count the skipped files before calling a run green."];
  const [one, two, three, four, five, six] = texts.map(text => leave(text).id) as [string, string, string, string, string, string];
  leave("Read the saved receipt and its owner before replaying an acknowledgement.", two);
  leave(texts[0]!); // A repeat: nothing a reader would see.
  revertRule((roleMemoryCollection()!.get(`r:${two}`) as RoleMemoryRule).versions![0]!, ago(4));
  deleteRule(six, ago(4, 1)); restoreRule(six, ago(4, 2));

  const feed = (await all<PanelChangeEntry>("changes")).items;
  expect(told(feed)).toEqual([`restored ${six} operator`, `removed ${six} operator`, `reworded ${two} operator`, `reworded ${two} agent`,
    ...[six, five, four, three, two, one].map(rule => `added ${rule} agent`)]);
  const change = (index: number) => (feed[index] as Extract<PanelChangeEntry, { kind: "change" }>).change;
  expect(change(1)).toMatchObject({ reason: "deleted", state: "active", scope: SCOPE });
  expect(change(2)).toMatchObject({ returned: true, rule: texts[1], before: { rule: "Read the saved receipt and its owner before replaying an acknowledgement." } });
  expect(change(3)).toMatchObject({ roleId: "builder", stageId: "build", rule: change(2).before!.rule, before: { rule: texts[1], why } });
  expect(change(8)).toMatchObject({ id: two, rule: texts[1], roleId: "builder", stageId: "build" });

  put(level(OTHER, []));
  const run = claimPass({ project: PROJECT, repoDir: root, now: START - 3 * DAY })!;
  const held = (scope: string) => (roleMemoryCollection()!.get(`s:${scope}`) as RoleMemoryScopeRow);
  const note = "Both observations need the same evidence.", wider = "Open the recorded sample and its receipt before comparing or replaying.";
  applyCuration(run, { scopes: [{ scope: SCOPE, revision: held(SCOPE).revision, order: [one, three, `split:${three}:1`, six] }, { scope: OTHER, revision: held(OTHER).revision, order: [five] }],
    merge: [{ into: one, from: [two], rule: wider, note }], move: [{ id: five, to: OTHER, note }], archive: [{ id: four, reason: "duplicate", against: one, note }],
    split: [{ id: three, note, parts: [{ to: SCOPE, rule: "Name the measured revision beside a duration." }, { to: SCOPE, rule: "Name the measured machine beside a duration." }] }] }, ago(3));
  const reworded = ["Check the zone before events are grouped by day.", "Check the calendar zone before events are grouped by day."];
  for (const [index, rule] of reworded.entries()) {
    applyCuration(run, { scopes: [{ scope: OTHER, revision: held(OTHER).revision, order: [five] }], rewrite: [{ id: five, rule, note }] }, ago(3, index + 1));
  }
  patchPass(run.id, { state: "succeeded", endedAt: ago(3, 3) });
  const [top, ...rest] = (await all<PanelChangeEntry>("changes")).items;
  expect(told(rest)).toEqual(told(feed));
  const drawn = (top as Extract<PanelChangeEntry, { kind: "run" }>).run;
  expect(drawn).toMatchObject({ id: run.id, state: "succeeded", own: true });
  expect(Object.fromEntries(Object.entries(drawn.groups).map(([did, group]) => [did, [group.count, group.items[0]!.id]]))).toEqual({
    joined: [1, two], reworded: [1, five], moved: [1, five], split: [1, three], removed: [1, four] });
  expect(drawn.groups.joined!.items[0]).toMatchObject({ into: { id: one, rule: wider }, note });
  expect(drawn.groups.moved!.items[0]).toMatchObject({ from: SCOPE, to: OTHER });
  // Reworded twice in one run: from the words before it to the words it left.
  expect(drawn.groups.reworded!.items[0]).toMatchObject({ rule: reworded[1], before: { rule: texts[4], why } });
  expect(drawn.groups.split!.items[0]!.parts).toHaveLength(1);
  const whole = await read<PanelPage<PanelChange> & { count: number }>("run", { target: run.id });
  expect([whole.count, whole.next, whole.items.map(item => item.did)]).toEqual([5, null, ["joined", "reworded", "moved", "split", "removed"]]);

  expect(told((await all<PanelChangeEntry>("changes", { only: "removed" })).items)).toEqual([`run ${run.id}`, `restored ${six} operator`, `removed ${six} operator`]);
  expect((await all<PanelChangeEntry>("changes", { only: "added" })).items).toHaveLength(6);
  expect((await all<PanelChangeEntry>("changes", { only: "reworded" })).items).toHaveLength(2);
  revertCuratorPass(run.id);
  const undone = (await read<PanelPage<PanelChangeEntry>>("changes")).items[0] as Extract<PanelChangeEntry, { kind: "run" }>;
  expect([undone.run.id, typeof undone.run.revertedAt, undone.run.groups.joined!.items[0]!.state]).toEqual([run.id, "string", "active"]);
});

test("the feed pages through ties, an entry longer than a page and both names of a project without a gap", async () => {
  const mine = Array.from({ length: 90 }, (_, index) => rule(index + 1)), old = Array.from({ length: 60 }, (_, index) => rule(index + 101, { scope: OLD_SCOPE }));
  const gone = Array.from({ length: 75 }, (_, index) => rule(index + 201, { state: "archived", reason: "budget", changedAt: ago(1), departures: [{ at: ago(1), reason: "budget", curated: true }] }));
  put(...mine, ...old, ...gone, level(SCOPE, mine.map(row => row.id), [...mine.map((row, index) => entry(index + 1, ago(6 - Math.floor(index / 20)), { added: [row.id] })), entry(91, ago(1), { archived: gone.map(row => row.id) })]),
    level(OLD_SCOPE, old.map(row => row.id), old.map((row, index) => entry(index + 1, ago(6 - Math.floor(index / 20)), { added: [row.id] }))));
  expect(persistProjectAliases([{ source: ALIAS, target: PROJECT, displayName: "Fixture" }])).toBe(true);
  const { items, sizes } = await all<PanelChangeEntry>("changes");
  expect(Math.max(...sizes)).toBe(30);
  expect(told(items.slice(0, 75))).toEqual(gone.map(row => `removed ${row.id} server`));
  expect(new Set(told(items)).size).toBe(items.length);
  expect(items).toHaveLength(225);
  expect(items.map(item => item.at)).toEqual(items.map(item => item.at).sort().reverse());
  expect(items.every(item => item.kind === "change" && item.change.scope === SCOPE)).toBe(true);
});

test("one feed read looks at a bounded number of entries and hands back where it stopped", async () => {
  const quiet = CHANGE_ROWS + 100;
  put(rule(1), rule(2), level(SCOPE, [id(1), id(2)], [entry(1, ago(9), { added: [id(1)] }), ...Array.from({ length: quiet }, (_, index) => entry(index + 2, ago(8, index), { archived: [id(2)] }))]));
  const first = await read<PanelPage<PanelChangeEntry>>("changes", { only: "added" });
  expect([first.items, typeof first.next]).toEqual([[], "string"]);
  expect(told((await all<PanelChangeEntry>("changes", { only: "added" })).items)).toEqual([`added ${id(1)} agent`]);
});

test("nothing of another project shows: neither its rules, levels nor runs, wherever they are linked", async () => {
  const SHARED = "machine", foreignText = "Text of the other project.", failure = "Failure of the other project.";
  const foreign = (n: number, extra: Partial<RoleMemoryRule> = {}) => rule(n, { scope: FOREIGN_SCOPE, rule: foreignText, why: foreignText, ...extra });
  put(rule(1, { scope: SHARED }), rule(2, { scope: SHARED, state: "archived", reason: "duplicate", against: id(90), changedAt: ago(2), departures: [{ at: ago(2), reason: "duplicate", curated: true }] }),
    rule(3, { scope: SHARED, state: "merged", mergedInto: id(91), mergedAt: ago(2), changedAt: ago(2) }), foreign(90), foreign(91), foreign(92, { hints: ["email_address"] }),
    foreign(93, { state: "archived", reason: "rewritten", versionOf: id(90) }),
    level(SHARED, [id(1)], [entry(1, ago(2), { by: "curator", pass: passId(7), created: [id(1), id(92)], rewritten: [{ id: id(90), version: id(93) }, { id: id(1), version: id(93) }],
      merged: [{ from: id(3), into: id(91) }, { from: id(90), into: id(1) }], moved: [{ id: id(1), from: FOREIGN_SCOPE, to: SHARED }, { id: id(90), from: SHARED, to: FOREIGN_SCOPE }],
      split: [{ id: id(1), parts: [id(1), id(92)] }], archived: [id(2), id(91)] })]),
    level(FOREIGN_SCOPE, [id(90), id(91), id(92)], [entry(1, ago(1), { added: [id(90)] }), entry(2, ago(1), { by: "curator", pass: passId(8), created: [id(91)] })]));
  curationCollection(true)!.boundedPatch(4, tx => { for (const n of [7, 8]) tx.put(pass(n, { project: FOREIGN, state: "failed", failure, skipped: [id(92)] })); });
  const { items } = await all<PanelChangeEntry>("changes");
  expect(told(items)).toEqual([`run ${passId(7)}`]);
  const run = (items[0] as { run: PanelRun }).run;
  expect(run).toMatchObject({ own: false, failure: null, counts: { calls: 0, changed: 0 }, skippedCount: 0 });
  expect(run.groups.joined).toMatchObject({ count: 1, items: [{ id: id(3) }] });
  expect(run.groups.moved!.items[0]).toMatchObject({ id: id(1), from: null, to: SHARED });
  const answers = [items, await read("run", { target: passId(7) }), await read("run", { target: passId(8) }), await read("overview"),
    ...await Promise.all([{}, { list: "removed" }, { only: "marked" }, { q: "other project" }, { q: id(90) }].map(params => read("rules", params as Record<string, string>)))].map(value => JSON.stringify(value));
  for (const planted of [id(90), id(91), id(92), id(93), FOREIGN, foreignText, failure, passId(8)]) for (const answer of answers) {
    // A removed rule names the rule it yielded to by id alone, as the present window does.
    const own = answer.replaceAll(`"against":"${id(90)}"`, "").replaceAll(`"mergedInto":"${id(91)}"`, "");
    expect(own.includes(planted)).toBe(false);
  }
});

test("rows written before the narrow tables existed give the same answers as rows written since", async () => {
  put(rule(1, { hints: ["email_address"], check: { at: ago(3), through: ago(3), pass: passId(1), decision: "keep", why: "It is right." } }),
    rule(2, { createdAt: ago(20), changedAt: ago(1), versions: [id(3)] }), rule(3, { versionOf: id(2), state: "archived", reason: "rewritten", changedAt: ago(4) }),
    rule(4, { state: "archived", reason: "deleted", changedAt: ago(1), departures: [{ at: ago(2), reason: "deleted", curated: false }] }),
    level(SCOPE, [id(1), id(2)], [entry(1, ago(20), { added: [id(1)] }), entry(2, ago(4), { rewritten: [{ id: id(2), version: id(3) }] }), entry(3, ago(2), { by: "operator", archived: [id(4)] })]),
    report(1, { applied: [id(1)], misled: [id(2)] }));
  roleMemoryCollection()!.boundedPatch(2, tx => { const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow; tx.put({ ...held, history: [...held.history, entry(4, ago(1), { added: [id(2)] })] }); });
  const tables = ["role_memory_rule_facts", "role_memory_rule_usage", "role_memory_rule_changes", "role_memory_rule_levels", "role_memory_rule_counts"];
  const file = path.join(root, "state.sqlite");
  closeStateWriterConnections();
  using peer = new Database(file);
  const dump = () => tables.map(table => peer.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
  const written = dump();
  expect(written.map(rows => rows.length)).toEqual([3, 2, 4, 1, 2]);
  for (const { name, type } of peer.query<{ name: string; type: string }, []>("SELECT name, type FROM sqlite_master WHERE name GLOB 'role_memory_rule_*' AND type <> 'table' AND sql IS NOT NULL").all()) peer.exec(`DROP ${type} ${name}`);
  for (const table of tables) peer.exec(`DROP TABLE ${table}`);
  initializeStateCollections(file, []);
  expect(dump()).toEqual(written);
  peer.query("DELETE FROM state_rows WHERE collection='role_memory' AND row_key IN (?, 'q:lane-1:build:1')").run(`r:${id(1)}`);
  const kept = dump();
  expect([kept[0]!.length, kept[1]!.length]).toEqual([2, 0]);
  expect(kept[4]).toEqual([{ scope: SCOPE, gone: 0, count: 1 }, { scope: SCOPE, gone: 1, count: 1 }]);
});
