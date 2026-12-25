import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { applyCuration, revertCuratorPass } from "@/lib/memory/curation/apply";
import { readCuration } from "@/lib/memory/curation/read";
import { claimPass, curationCollection, patchPass, type CuratorPass } from "@/lib/memory/curation/store";
import type { PanelChange, PanelChangeEntry, PanelRun } from "@/lib/memory/ruleChanges";
import { CHANGE_ROWS, changesPage, runPage } from "@/lib/memory/ruleChanges";
import { projectFamilies } from "@/lib/memory/ruleMarks";
import { levelNumbersReader, panelNumbers, ruleFactsReader, RULE_LIST_ROWS, ruleListPage, type PanelContext, type PanelRuleList } from "@/lib/memory/rulePanelLists";
import type { PanelCursor, PanelLocatedRule, PanelPage, PanelVersion, RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import { deleteRule, leaveLessons, recordLessonRequest, restoreRule, revertRule, roleMemoryCollection } from "@/lib/memory/roleStore";
import type { RoleMemoryRule, RoleMemoryScopeRow, ScopeHistoryEntry } from "@/lib/memory/roleTypes";
import { ruleFactsDatabase, ruleUsageCounts } from "@/lib/memory/roleViewSource";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { GET, POST } from "./route";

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

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new NextRequest("http://localhost/api/role-memory", { method: "POST", headers: { host: "localhost", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
/** A search comes as a POST, as the window sends it; everything else is in the URL. */
const get = (panel: string, params: Record<string, string> = {}, project = PROJECT) =>
  "q" in params ? post({ project, panel, ...params }) : GET(new NextRequest(`http://localhost/api/role-memory?${new URLSearchParams({ project, panel, ...params })}`, { headers: { host: "localhost" } }));
async function read<T>(panel: string, params: Record<string, string> = {}, project = PROJECT) {
  const response = await get(panel, params, project), body: unknown = await response.json();
  expect([response.status, response.status === 200 ? null : body]).toEqual([200, null]);
  return body as T;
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
const told = (items: PanelChangeEntry[]) => items.map(item => item.kind === "run" ? `run ${item.run.id}` : item.kind === "broken" ? `broken ${item.pass.id}` : `${item.change.did} ${item.change.id} ${item.change.by}`);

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
  expect(overview.scopes.find(scope => scope.scope === SCOPE)).toMatchObject({ leftCount: 3, week: { added: 1, reworded: 0, marked: 2 } });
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
  put(rule(1), rule(2, { scope: FOREIGN_SCOPE }), level(SCOPE, [id(1)], [entry(1, ago(9), { added: [id(1)] }), ...Array.from({ length: quiet }, (_, index) => entry(index + 2, ago(8, index), { archived: [id(2)] }))]));
  const first = await read<PanelPage<PanelChangeEntry>>("changes");
  expect([first.items, typeof first.next]).toEqual([[], "string"]);
  expect(told((await all<PanelChangeEntry>("changes")).items)).toEqual([`added ${id(1)} agent`]);
  // A filter reads its own rows alone, however much else happened.
  const added = await read<PanelPage<PanelChangeEntry>>("changes", { only: "added" });
  expect([told(added.items), added.next]).toEqual([[`added ${id(1)} agent`], null]);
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
    rule(2, { createdAt: ago(20), changedAt: ago(1), versions: [id(6), id(3)], importedVersions: 1 }), rule(6, { versionOf: id(2), state: "archived", reason: "rewritten", changedAt: ago(1) }), rule(3, { versionOf: id(2), state: "archived", reason: "rewritten", changedAt: ago(4) }),
    rule(4, { state: "archived", reason: "deleted", changedAt: ago(1), departures: [{ at: ago(2), reason: "deleted", curated: false }] }),
    level(SCOPE, [id(1), id(2)], [entry(1, ago(20), { added: [id(1)] }), entry(2, ago(4), { rewritten: [{ id: id(2), version: id(3) }] }), entry(3, ago(2), { by: "operator", archived: [id(4)] })]),
    rule(5, { scope: OTHER }), level(OTHER, [id(5)], [entry(1, ago(3), { by: "curator", pass: passId(1), created: [id(5)], merged: [{ from: id(4), into: id(5) }], notes: [{ id: id(5), note: "One reason." }] })]),
    report(1, { applied: [id(1)], misled: [id(2)] }), report(2, { misled: [id(1), id(2)], usageAt: ago(5) }), report(3, { misled: [id(1), id(2)], usageAt: ago(1) }));
  roleMemoryCollection()!.boundedPatch(2, tx => { const held = tx.get(`s:${SCOPE}`) as RoleMemoryScopeRow; tx.put({ ...held, history: [...held.history, entry(4, ago(1), { added: [id(2)] })] }); });
  const tables = ["role_memory_rule_facts", "role_memory_rule_usage", "role_memory_rule_changes", "role_memory_rule_levels", "role_memory_rule_counts", "role_memory_rule_entries", "role_memory_rule_runs", "role_memory_rule_uses", "role_memory_rule_run_rules", "role_memory_rule_run_counts"];
  const file = path.join(root, "state.sqlite");
  closeStateWriterConnections();
  using peer = new Database(file);
  const dump = () => tables.map(table => peer.query(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row) as unknown));
  const written = dump();
  expect(written.map(rows => rows.length)).toEqual([4, 6, 6, 2, 5, 5, 1, 2, 2, 2]);
  for (const { name, type } of peer.query<{ name: string; type: string }, []>("SELECT name, type FROM sqlite_master WHERE name GLOB 'role_memory_rule_*' AND type <> 'table' AND sql IS NOT NULL").all()) peer.exec(`DROP ${type} ${name}`);
  for (const table of tables) peer.exec(`DROP TABLE ${table}`);
  initializeStateCollections(file, []);
  expect(dump()).toEqual(written);
  peer.query("DELETE FROM state_rows WHERE collection='role_memory' AND (row_key=? OR row_key GLOB 'q:*')").run(`r:${id(1)}`);
  const kept = dump();
  expect([kept[0]!.length, kept[1]!.length, kept[7]!.length]).toEqual([3, 0, 0]);
  const family = `role:${PROJECT}:`;
  expect(kept[4]).toEqual([["", 0, 2], ["", 1, 1], [OTHER, 0, 1], [SCOPE, 0, 1], [SCOPE, 1, 1]].map(([scope, gone, count]) => ({ family, scope, gone, count })));
});

const runOf = (item: PanelChangeEntry | undefined) => { if (item?.kind !== "run") throw new Error("expected a run"); return item.run; };
const changeOf = (item: PanelChangeEntry | undefined) => { if (item?.kind !== "change") throw new Error("expected a change"); return item.change; };
const held = (scope: string) => roleMemoryCollection()!.get(`s:${scope}`) as RoleMemoryScopeRow;
/** One curator run at a time of its own, with the reads a real one makes. */
async function curate(days: number, order: string[], edits: Partial<Parameters<typeof applyCuration>[1]>, readFirst = false) {
  const run = claimPass({ project: PROJECT, repoDir: root, now: START - days * DAY })!;
  if (readFirst) await readCuration(run, SCOPE, undefined, START - days * DAY + 1);
  applyCuration(run, { scopes: [{ scope: SCOPE, revision: held(SCOPE).revision, order }], ...edits }, ago(days, 2));
  patchPass(run.id, { state: "succeeded", endedAt: ago(days, 3) });
  return run.id;
}

test("the words of a search never stand in a URL, and a refused search says nothing of them", async () => {
  const phrase = "ordinary phrase", foreign = { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" };
  put(rule(1, { rule: "Keep the ordinary phrase in one place." }), rule(2, { state: "archived", reason: "deleted", why: "The ordinary phrase had moved." }), level(SCOPE, [id(1)]));
  const url = await GET(new NextRequest(`http://localhost/api/role-memory?${new URLSearchParams({ project: PROJECT, panel: "rules", q: phrase })}`, { headers: { host: "localhost" } }));
  expect([url.status, await url.text()]).toEqual([400, "{}"]);
  for (const [list, found] of [["active", id(1)], ["removed", id(2)]] as const) expect(ids(await read<PanelRuleList>("rules", { list, q: phrase }))).toEqual([found]);
  const search = { project: PROJECT, panel: "rules", q: phrase };
  // A body that never ends is let go at the limit, whoever sends it; what it held is said nowhere.
  let sent = 0, cancelled = false;
  const endless = new ReadableStream<Uint8Array>({ pull(stream) { sent += 1024; stream.enqueue(new TextEncoder().encode(phrase.padEnd(1024))); }, cancel() { cancelled = true; } });
  const flood = await POST(new NextRequest("http://localhost/api/role-memory", { method: "POST", headers: { host: "localhost" }, body: endless, duplex: "half" } as ConstructorParameters<typeof NextRequest>[1]));
  expect([flood.status, await flood.text(), cancelled]).toEqual([400, "{}", true]);
  expect(sent).toBeLessThanOrEqual(12 * 1024);
  const declared = await post({ ...search, project: "x".repeat(9000) }, { "content-length": "9100" });
  expect([declared.status, await declared.text()]).toEqual([400, "{}"]);
  // Who may ask and who may write is still judged first and last.
  expect((await post("x".repeat(9000), foreign)).status).toBe(403);
  for (const response of [await post({ ...search, list: "all" }), await post({ ...search, panel: "changes" }), await post({ ...search, extra: "field" }), await post({ ...search, q: [phrase] }),
    await post({ ...search, cursor: "A".repeat(9000) }), await post(`{"panel":"rules","q":"${phrase}`), await post(search, foreign)]) {
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.text()).not.toContain("ordinary");
  }
});

test("a rule removed and put back keeps the words each line was about, whatever it says now", async () => {
  const words = ["Read the first words of the record.", "Read the second words of the record.", "Read the third words of the record."];
  put(rule(1, { rule: words[0] }), level(SCOPE, [id(1)], [entry(1, ago(30, 1), { added: [id(1)] })]));
  deleteRule(id(1), ago(6)); restoreRule(id(1), ago(5));
  put({ ...(roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule), keptByOperatorAt: undefined } as RoleMemoryRule);
  await curate(4, [id(1)], { rewrite: [{ id: id(1), rule: words[1]!, note: "The first reason." }] });
  await curate(3, [id(1)], { rewrite: [{ id: id(1), rule: words[2]!, note: "The second reason." }] });
  const { items } = await all<PanelChangeEntry>("changes");
  expect(items.map(item => item.kind)).toEqual(["run", "run", "change", "change", "change"]);
  // Each run keeps its own reason, in the sample and among all its rules.
  for (const [index, note, before, after] of [[0, "The second reason.", 1, 2], [1, "The first reason.", 0, 1]] as const) {
    const expected = { id: id(1), note, rule: words[after], before: { rule: words[before] }, state: "active" };
    expect(runOf(items[index]).groups.reworded!.items[0]).toMatchObject(expected);
    expect((await read<PanelPage<PanelChange>>("run", { target: runOf(items[index]).id, only: "reworded" })).items[0]).toMatchObject(expected);
  }
  expect(items.slice(2).map(item => { const { did, rule, state } = changeOf(item); return [did, rule, state]; })).toEqual([["restored", words[0], "active"], ["removed", words[0], "active"], ["added", words[0], "active"]]);
  deleteRule(id(1), ago(1));
  const later = (await all<PanelChangeEntry>("changes")).items;
  expect([changeOf(later[0]).rule, changeOf(later[4]).rule, changeOf(later[4]).state]).toEqual([words[2], words[0], "archived"]);
});

test("a run that only kept marked rules or changed their order is one entry an undo takes back; one that changed nothing is quiet", async () => {
  put(rule(1), rule(2), level(SCOPE, [id(1), id(2)]), report(1, { misled: [id(1)], usageAt: ago(6) }));
  const marked = async () => ids(await read<PanelRuleList>("rules", { only: "marked" }));
  // The curator names the best rule first; the level keeps it last.
  const quiet = await curate(5, [id(2), id(1)], {});
  const keeping = await curate(4, [id(2), id(1)], { keep: [{ id: id(1), note: "The report misread the rule." }] }, true);
  const turning = await curate(3, [id(1), id(2)], {});
  expect(await marked()).toEqual([]);
  const { items } = await all<PanelChangeEntry>("changes");
  expect(told(items)).toEqual([`run ${turning}`, `run ${keeping}`]);
  expect(runOf(items[0])).toMatchObject({ reordered: true, groups: {} });
  expect(runOf(items[1]).groups).toMatchObject({ kept: { count: 1, items: [{ did: "kept", id: id(1), note: "The report misread the rule." }] } });
  const passes = (await read<RoleMemoryPanelView>("overview")).curation.passes;
  expect(passes.map(pass => [pass.id, pass.told ?? false])).toEqual([[turning, true], [keeping, true], [quiet, false]]);
  await revertCuratorPass(turning, ago(2));
  expect(held(SCOPE).active).toEqual([id(1), id(2)]);
  await revertCuratorPass(keeping, ago(1));
  expect(await marked()).toEqual([id(1)]);
  expect((await all<PanelChangeEntry>("changes")).items.map(item => item.kind === "run" && typeof item.run.revertedAt)).toEqual(["string", "string"]);
});

test("a run of any length gives every rule once, with true totals", async () => {
  const count = 1100, run = passId(5), rows = Array.from({ length: count }, (_, index) => rule(index + 1, { curatedAt: ago(2) }));
  const versions = rows.slice(0, 40).map((row, index) => rule(5000 + index, { versionOf: row.id, state: "archived", reason: "rewritten", changedAt: ago(2) }));
  for (const [index, version] of versions.entries()) rows[index]!.versions = [version.id];
  put(...rows, ...versions, level(SCOPE, rows.map(row => row.id), [
    // One entry for each rule, in one instant, then forty of them once more in a later call.
    ...rows.map((row, index) => entry(index + 1, ago(2), { by: "curator", pass: run, created: [row.id] })),
    ...versions.map((version, index) => entry(count + index + 1, ago(2, 5), { by: "curator", pass: run, rewritten: [{ id: version.versionOf!, version: version.id }] })),
    entry(2000, ago(2, 6), { by: "curator", pass: run, created: [rows[0]!.id] })]));
  curationCollection(true)!.boundedPatch(1, tx => { tx.put(pass(5)); });
  const drawn = runOf((await read<PanelPage<PanelChangeEntry>>("changes")).items[0]);
  expect(Object.fromEntries(Object.entries(drawn.groups).map(([did, group]) => [did, group.count]))).toEqual({ added: count, reworded: 40 });
  const first = await read<PanelPage<PanelChange> & { count: number }>("run", { target: run });
  expect(first.count).toBe(count + 40);
  const whole = (await all<PanelChange>("run", { target: run })).items;
  expect([whole.length, new Set(whole.map(item => `${item.did} ${item.id}`)).size]).toEqual([count + 40, count + 40]);
  const reworded = await all<PanelChange>("run", { target: run, only: "reworded" });
  expect(new Set(reworded.items.map(item => item.id))).toEqual(new Set(versions.map(row => row.versionOf!)));
  expect((await get("run", { target: run, only: "all" })).status).toBe(400);
});

test("runs that broke off are read a page at a time and the oldest of them is still reached", async () => {
  put(rule(1), level(SCOPE, [id(1)], [entry(1, ago(29), { added: [id(1)] })]));
  const count = 700;
  for (let start = 0; start < count; start += 100) curationCollection(true)!.boundedPatch(200, tx => {
    for (let n = start; n < start + 100; n++) tx.put(pass(n + 1, { state: n % 2 ? "failed" : "partial", claimedAt: ago(20, n), endedAt: ago(20, n), failure: "The run stopped." }));
  });
  const first = await read<PanelPage<PanelChangeEntry>>("changes");
  expect([first.items.length, first.items[0]!.kind, typeof first.next]).toEqual([30, "broken", "string"]);
  const { items } = await all<PanelChangeEntry>("changes");
  expect(told(items)).toEqual([...Array.from({ length: count }, (_, index) => `broken ${passId(count - index)}`), `added ${id(1)} agent`]);
});

test("rules that left before changes were kept are browsed without a question and come back", async () => {
  const old = Array.from({ length: 70 }, (_, index) => rule(index + 1, { state: "archived", reason: "deleted", changedAt: ago(20, Math.floor(index / 3)) }));
  put(...old, level(SCOPE, []));
  expect((await all("changes")).items).toEqual([]);
  const { items, sizes } = await all<PanelLocatedRule>("rules", { list: "removed", order: "left" });
  expect([items.length, new Set(items.map(item => item.rule.id)).size, Math.max(...sizes)]).toEqual([70, 70, 32]);
  expect(items[0]!.rule.id).toBe(id(70));
  restoreRule(id(1));
  expect(ids(await read<PanelRuleList>("rules"))).toEqual([id(1)]);
});

test("a rule was reworded when its present words came, for its row and for every count alike", async () => {
  const at = (n: number) => ago(5, n);
  put(rule(1, { source: { roleId: "builder" } as RoleMemoryRule["source"] }), rule(2), rule(3), rule(4, { revisedBy: { by: "curator", at: ago(1) }, curatedAt: ago(1), changedAt: ago(1) }), level(SCOPE, [1, 2, 3, 4].map(id)), level(OTHER, []));
  const run = claimPass({ project: PROJECT, repoDir: root, now: START - 5 * DAY })!;
  applyCuration(run, { scopes: [{ scope: SCOPE, revision: held(SCOPE).revision, order: [id(4), id(3), id(1)] }, { scope: OTHER, revision: held(OTHER).revision, order: [id(2)] }],
    rewrite: [{ id: id(1), rule: "Read the first record and its date before changing it.", note: "Clearer." }], move: [{ id: id(2), to: OTHER, note: "It is for the other role." }] }, at(1));
  patchPass(run.id, { state: "succeeded", endedAt: at(2) });
  const reworded = async () => {
    const overview = await read<RoleMemoryPanelView>("overview"), rules = (await read<PanelRuleList>("rules")).items;
    return { count: overview.numbers!.reworded, levels: overview.scopes.reduce((sum, scope) => sum + scope.week.reworded, 0),
      listed: ids(await read<PanelRuleList>("rules", { only: "reworded" })), dated: rules.filter(item => item.rule.worded).map(item => [item.rule.id, item.rule.worded]) };
  };
  expect(await reworded()).toEqual({ count: 1, levels: 1, listed: [id(1)], dated: [[id(1), { at: at(1), by: "curator" }]] });
  // An undo that brings only the order back rewords nothing; one that brings words back does, that day.
  const turn = await curate(4, [id(3), id(4), id(1)], {});
  await revertCuratorPass(turn, ago(3));
  expect((await reworded()).dated).toEqual([[id(1), { at: at(1), by: "curator" }]]);
});

test("a report on a rule moves its level's number, so a held list knows that it is old", async () => {
  put(rule(1), rule(2, { scope: OTHER }), level(SCOPE, [id(1)]), level(OTHER, [id(2)]));
  const used = async () => { const { scopes } = await read<RoleMemoryPanelView>("overview"); return [SCOPE, OTHER].map(scope => scopes.find(row => row.scope === scope)!.used); };
  const before = await used();
  put(report(1, { applied: [id(1)], usageAt: ago(1) }));
  const after = await used();
  expect([after[0]! > before[0]!, after[1] === before[1]]).toEqual([true, true]);
  put(report(2, { misled: [id(1)], usageAt: ago(1, 1) })); // The rule was not marked, then is; a second report leaves the count of marks alone.
  const marked = await used();
  put(report(3, { misled: [id(1)], usageAt: ago(1, 2) }));
  expect((await used())[0]).toBeGreaterThan(marked[0]!);
});

/* What the reads ask the store for, statement by statement. */
function watched() {
  const statements = new Set<string>(), db = ruleFactsDatabase();
  let rows = 0;
  const spy = new Proxy(db, { get: (target, name) => name !== "query" ? Reflect.get(target, name) : (sql: string) => {
    statements.add(sql);
    const query = target.query(sql);
    return { all: (...bound: string[]) => { const found = query.all(...bound); rows += found.length; return found; }, get: (...bound: string[]) => { const found = query.get(...bound); if (found) rows++; return found; } };
  } }) as Database;
  const context = (): PanelContext => ({ db: spy, family: [PROJECT], families: projectFamilies([PROJECT]), now: START, pageBytes: 512 * 1024, scope: raw => raw.startsWith(`${"role:"}${FOREIGN}`) ? null : raw,
    rule: rule => ({ scope: SCOPE, rule: { id: rule } }) as PanelLocatedRule, pass: () => null });
  const cursor = (from: string | null): PanelCursor => {
    const decoded = from === null ? null : JSON.parse(from) as [string, string];
    return { pair: () => decoded, next: (value: unknown) => JSON.stringify(value) } as PanelCursor;
  };
  const plans = () => [...statements].flatMap(sql => db.query<{ detail: string }, (string | null)[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null)).map(row => row.detail));
  /** The statements that go over a range to count or gather it. */
  const summed = () => [...statements].filter(sql => db.query<{ opcode: string }, (string | null)[]>(`EXPLAIN ${sql}`).all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null)).some(step => step.opcode === "AggStep"));
  return { db: spy, context, cursor, plans, summed, count: (work: () => void) => { const before = rows; work(); return rows - before; } };
}

test("the numbers of a project cost the same however many other projects and roles the store holds", () => {
  const ranks = Array.from({ length: 12 }, (_, index) => `role:${PROJECT}:rank-${index}`);
  const fill = (scope: string, from: number) => put(...Array.from({ length: 20 }, (_, index) => rule(from + index, { scope, createdAt: ago(index % 9), hints: index ? [] : ["email_address"] })), level(scope, Array.from({ length: 20 }, (_, index) => id(from + index))));
  fill(SCOPE, 1);
  const { context, cursor, plans, count } = watched();
  let numbers = panelNumbers(context());
  const overview = () => { numbers = panelNumbers(context()); levelNumbersReader(context())([SCOPE]); };
  const alone = count(overview);
  expect(numbers).toMatchObject({ active: 20, numbers: { marked: 1, removed: 0 } });
  for (let n = 0; n < 40; n++) fill(`role:other-${n}:builder`, 1000 + n * 20);
  for (const [n, scope] of ranks.entries()) fill(scope, 5000 + n * 20);
  // Neither the roles of this project nor the other projects add a row to read.
  expect(count(overview)).toBe(alone);
  expect(numbers.active).toBe(260);
  ruleListPage(context(), { list: "active", order: "oldest" }, cursor(null)); ruleListPage(context(), { list: "active", order: "newest", only: "marked", scope: SCOPE }, cursor(JSON.stringify([ago(1), id(1)])));
  ruleListPage(context(), { list: "removed", order: "left" }, cursor(JSON.stringify([ago(1), id(1)]))); ruleListPage(context(), { list: "active", order: "oldest", only: "new" }, cursor(null));
  for (const only of [undefined, "added", "removed"] as const) changesPage(context(), only, cursor(JSON.stringify([ago(1), "c"])));
  runPage(context(), passId(1), undefined, cursor(null));
  // Every one of them walks an index range; none passes over a table.
  const read = plans();
  expect(read.length).toBeGreaterThan(20);
  expect(read.filter(step => /^SCAN (?!\(|value|wanted|range|json|left|level|teller|shown|\d+ CONSTANT)/u.test(step))).toEqual([]);
});

test("a list counts every row it takes, those it reads ahead among them, and still gives each match once", () => {
  const levels = Array.from({ length: 24 }, (_, index) => index ? `role:${PROJECT}:rank-${index}` : SCOPE), each = 160;
  /* Every second instant is shared by rules of all levels, and one rule in a hundred matches. */
  const rows = levels.flatMap((scope, at) => Array.from({ length: each }, (_, index) => rule(at * each + index + 1, { scope, createdAt: ago(20 - Math.floor(index / 2) / 10), ...((at * each + index) % 100 ? {} : { rule: "Keep the needle where it was found." }) })));
  put(...rows, ...levels.map((scope, at) => level(scope, rows.slice(at * each, (at + 1) * each).map(row => row.id))));
  const { context, cursor, count } = watched();
  for (const query of [{ list: "active", order: "oldest", search: "needle" }, { list: "active", order: "newest", only: "reworded" }, { list: "active", order: "newest" }] as const) {
    const found: string[] = [];
    let from: string | null = null, turns = 0;
    do {
      const page: { value?: PanelRuleList } = {}, start = from;
      const read = count(() => { page.value = ruleListPage(context(), query, cursor(start)); });
      // A search also reads the text of each rule it takes.
      expect(read).toBeLessThanOrEqual(RULE_LIST_ROWS * ("search" in query ? 2 : 1));
      found.push(...ids(page.value!)); from = page.value!.next;
      if (++turns > 200) throw new Error("the pages did not end");
    } while (from);
    const wanted = "search" in query ? rows.filter(row => row.rule.includes("needle")) : "only" in query ? [] : rows;
    expect(found).toHaveLength(wanted.length);
    expect(new Set(found)).toEqual(new Set(wanted.map(row => row.id)));
  }
});

test("a shared rule's reports are kept as numbers that match a count of them after every kind of write", async () => {
  put(rule(1, { check: { at: ago(4), through: ago(5), reports: ["q:lane-2:build:1"], pass: passId(1), decision: "keep", why: "It is right." } }), level(SCOPE, [id(1)]),
    ...Array.from({ length: 300 }, (_, index) => report(index + 1, { [index % 3 ? "applied" : "misled"]: [id(1)], usageAt: index < 4 ? ago(5) : ago(8 - index / 50) })));
  const db = ruleFactsDatabase(), { db: spy, summed } = watched();
  const agree = () => {
    const all = db.query<{ misled: number; at: string; row_key: string }, [string]>("SELECT misled, at, row_key FROM role_memory_rule_usage WHERE rule_id=?").all(id(1));
    const { check } = roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule;
    const of = (misled: number) => all.filter(row => row.misled === misled), last = (misled: number) => of(misled).map(row => row.at).sort().at(-1)!;
    const open = of(1).filter(row => row.at > (check?.through ?? "") || row.at === check?.through && !check.reports?.includes(row.row_key)).length;
    const facts = ruleFactsReader(spy)(roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule);
    expect(facts).toMatchObject({ applied: { count: of(0).length, at: last(0) }, misled: { count: of(1).length, at: last(1) } });
    expect(facts.mark?.misled ?? 0).toBe(open);
    return [of(0).length, of(1).length, open];
  };
  const first = agree();
  put(report(301, { misled: [id(1)], usageAt: ago(0) }), report(1, { applied: [id(1)], usageAt: ago(5) }), report(2, { misled: [id(1)], usageAt: ago(5) }));
  expect(agree()).toEqual([first[0]!, first[1]! + 1, expect.any(Number)]);
  // The decision covers all but the newest one, and an undo of it opens the older ones again.
  const row = roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule;
  put({ ...row, check: { ...row.check!, through: ago(1), reports: [] } });
  expect(agree()[2]).toBe(1);
  put({ ...row, check: undefined } as RoleMemoryRule);
  expect(agree()[2]).toBe(first[1]! + 1);
  { using peer = new Database(path.join(root, "state.sqlite")); peer.exec("DELETE FROM state_rows WHERE collection='role_memory' AND row_key='q:lane-301:build:1'"); }
  expect(agree()[1]).toBe(first[1]!);
  // Neither the reader nor the writer goes over the reports again.
  expect(summed()).toEqual([]);
  const triggers = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='role_memory_rule_usage'").all();
  expect(triggers).toHaveLength(2);
});

test("a run costs the same to show whatever its length, and counts each rule once through repeats and moves", async () => {
  const shown = (count: number, from: number, n: number) => {
    const rows = Array.from({ length: count }, (_, index) => rule(from + index, { curatedAt: ago(2), changedAt: ago(2) }));
    put(...rows); return entry(n, ago(2, n), { by: "curator", pass: passId(n), created: rows.map(row => row.id) });
  };
  const short = shown(40, 1, 1), long = shown(3000, 1001, 2);
  put(level(SCOPE, [], [short, long, entry(3, ago(1), { by: "curator", pass: passId(2), created: long.created!.slice(0, 500) })]));
  curationCollection(true)!.boundedPatch(2, tx => { for (const n of [1, 2]) tx.put(pass(n)); });
  const { context, cursor, count, summed } = watched(), pages: ReturnType<typeof runPage>[] = [];
  const costs = [1, 2].map(n => count(() => { pages.push(runPage(context(), passId(n), undefined, cursor(null))); }));
  expect(pages.map(page => page.count)).toEqual([40, 3000]);
  // The numbers of the long run come in one row, as those of the short one do; the rules shown cost the same.
  expect(Math.abs(costs[0]! - costs[1]!)).toBeLessThanOrEqual(pages[0]!.items.length);
  const feed = count(() => { const { items } = changesPage(context(), undefined, cursor(null)); expect(items.map(item => runOf(item).groups.added!.count)).toEqual([3000, 40]); });
  expect(feed).toBeLessThan(100);
  expect(summed().filter(sql => /role_memory_rule_(?:changes|run)/u.test(sql))).toEqual([]);
  // A rule that now belongs elsewhere is counted there, and one that returns is counted here again.
  const move = (scope: string) => put({ ...(roleMemoryCollection()!.get(`r:${id(1001)}`) as RoleMemoryRule), scope });
  const total = async () => (await read<{ count: number }>("run", { target: passId(2) })).count;
  move(FOREIGN_SCOPE); expect(await total()).toBe(2999);
  expect((await all<PanelChange>("run", { target: passId(2) }, PROJECT, 120)).items).toHaveLength(2999);
  move("machine"); expect(await total()).toBe(3000);
  put({ ...rule(9000), state: "active" });
  expect(await total()).toBe(3000);
});

test("the place of one wording is found by a seek, however many the rule has had", async () => {
  const versions = Array.from({ length: 900 }, (_, index) => rule(2000 + index, { versionOf: id(1), state: "archived", reason: "rewritten", rule: `Read record one, wording ${index}.`, changedAt: ago(20, index) }));
  put(rule(1, { rule: "Read record one, the present wording.", versions: versions.map(row => row.id) }), ...versions, level(SCOPE, [id(1)], versions.map((row, index) => entry(index + 1, row.changedAt, { rewritten: [{ id: id(1), version: row.id }] }))));
  const { context, cursor, plans } = watched();
  const { items } = changesPage(context(), "reworded", cursor(null));
  expect(items.map(item => changeOf(item).before!.rule)).toEqual(Array.from({ length: 30 }, (_, index) => `Read record one, wording ${899 - index}.`));
  expect(items.map(item => changeOf(item).rule).slice(0, 2)).toEqual(["Read record one, the present wording.", "Read record one, wording 899."]);
  expect(plans().filter(step => step.includes("role_memory_panel_wording"))).toEqual(["SEARCH role_memory_panel_members USING COVERING INDEX role_memory_panel_wording (owner_key=? AND member_id=?)"]);
});

test("a rule reworded and moved in one call keeps a reason for each, also once the rows are built anew", async () => {
  put(rule(1), rule(2, { state: "archived", reason: "stale", note: "An old reason to leave.", changedAt: ago(6) }), level(SCOPE, [id(1)]), level(OTHER, []));
  const run = claimPass({ project: PROJECT, repoDir: root, now: START - 5 * DAY })!;
  applyCuration(run, { scopes: [{ scope: SCOPE, revision: held(SCOPE).revision, order: [id(2)] }, { scope: OTHER, revision: held(OTHER).revision, order: [id(1)] }], restore: [id(2)],
    rewrite: [{ id: id(1), rule: "Read the first record and its date before changing it.", note: "The date was missing." }], move: [{ id: id(1), to: OTHER, note: "The architect changes it." }] }, ago(5, 1));
  patchPass(run.id, { state: "succeeded", endedAt: ago(5, 2) });
  const reasons = async () => Object.fromEntries((await read<PanelPage<PanelChange>>("run", { target: run.id })).items.map(item => [item.did, item.note]));
  const wanted = { reworded: "The date was missing.", moved: "The architect changes it.", restored: undefined };
  expect(await reasons()).toEqual(wanted);
  expect((roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule).note).toBe("The date was missing.");
  revertRule((roleMemoryCollection()!.get(`r:${id(1)}`) as RoleMemoryRule).versions![0]!, ago(1));
  expect(await reasons()).toEqual(wanted);
  const file = path.join(root, "state.sqlite");
  closeStateWriterConnections();
  { using peer = new Database(file); peer.exec("DROP TRIGGER role_memory_rule_entries_told"); }
  initializeStateCollections(file, []);
  expect(await reasons()).toEqual(wanted);
});

test("an earlier wording keeps its own day and author when the rule was moved or undone after it", async () => {
  put(rule(1), rule(2), level(SCOPE, [id(1), id(2)]), level(OTHER, []));
  const pass = (days: number, scopes: [string, string[]][], edits: Partial<Parameters<typeof applyCuration>[1]>) => {
    const run = claimPass({ project: PROJECT, repoDir: root, now: START - days * DAY })!;
    applyCuration(run, { scopes: scopes.map(([scope, order]) => ({ scope, revision: held(scope).revision, order })), ...edits }, ago(days, 1));
    patchPass(run.id, { state: "succeeded", endedAt: ago(days, 2) }); return run.id;
  };
  const lesson = (n: number, days: number, target: string, text: string) => {
    const from = { project: PROJECT, pipelineId: `lane-${n}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" };
    recordLessonRequest({ ...from, at: ago(days) });
    leaveLessons({ request: from, source: from, none: null, now: ago(days, 1), lessons: [], rewrite: { id: target, rule: text, why: "A change was once made unseen." } });
  };
  const versions = async (n: number) => (await read<PanelPage<PanelVersion>>("versions", { target: id(n) })).items.map(({ rule, createdAt, worded, revisedBy }) => ({ rule, createdAt, worded, signed: revisedBy?.by }));
  // Moved first, worded anew by the curator, moved back and worded by an agent.
  pass(9, [[SCOPE, [id(2)]], [OTHER, [id(1)]]], { move: [{ id: id(1), to: OTHER, note: "It is theirs." }] });
  pass(8, [[SCOPE, [id(2)]], [OTHER, [id(1)]]], { rewrite: [{ id: id(1), rule: "Read the first record with its date.", note: "Clearer." }] });
  pass(7, [[SCOPE, [id(1), id(2)]], [OTHER, []]], { move: [{ id: id(1), to: SCOPE, note: "It was ours." }] });
  lesson(1, 6, id(1), "Read the first record with its date and author.");
  expect(await versions(1)).toEqual([
    { rule: "Read the first record with its date.", createdAt: ago(30, 1), worded: { at: ago(8, 1), by: "curator" }, signed: undefined },
    { rule: "Read record 1 before changing it.", createdAt: ago(30, 1), worded: undefined, signed: undefined }]);
  // A new order that was undone signs the rule for its owner, and words nothing.
  await revertCuratorPass(pass(5, [[SCOPE, [id(2), id(1)]]], {}), ago(4));
  lesson(2, 3, id(2), "Read the second record with its date.");
  expect(await versions(2)).toEqual([{ rule: "Read record 2 before changing it.", createdAt: ago(30, 2), worded: undefined, signed: undefined }]);
  // The present words are the agent's, moved or not.
  pass(2, [[SCOPE, [id(1)]], [OTHER, [id(2)]]], { move: [{ id: id(2), to: OTHER, note: "It is theirs." }] });
  const present = (await read<PanelPage<PanelLocatedRule>>("rule", { target: id(2) })).items[0]!.rule;
  expect(present.worded).toEqual({ at: ago(3, 1), by: "agent", roleId: "builder" });
});
