import { afterAll, beforeEach, expect, test } from "bun:test";
import { logRequests } from "next/dist/server/dev/log-requests";
import { ago, ahead, clockAt, dom, level, many, pass, rule, withRules, type Mounted, type Read } from "./rulesWindow.harness";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { PanelChange } from "@/lib/memory/ruleChanges";
import type { SampleView } from "./rolePanel.fixture";

const { LearnedRulesRow, LearnedRulesWindowHost } = await import("./LearnedRules");
const { RulesWindow } = await import("./RulesWindow");
const { levelOf, ruleWords } = await import("./ruleWords");
beforeEach(() => setLocale("en"));
afterAll(() => dom.happyDOM.close());

const en = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const HERE = (project: string, role = "builder") => `role:${project}:${role}`;
/** Two roles, those shared by all, and what left: 40 rules in the builder's level, so it takes more than one page. */
const sample = (project: string, more: Partial<SampleView> = {}): SampleView => ({ project, enabled: true, scopes: [
  level(HERE(project), [...many("b", 38), rule("b_new", { createdAt: ago(1), roleId: "reviewer" }), rule("b_worded", { createdAt: ago(200), revisedBy: { by: "curator", at: ago(2) }, versions: [{ id: "v1", rule: "Rule b_worded said it otherwise.", why: "An earlier reason.", hints: [], createdAt: ago(200) }] })],
    [rule("b_gone", { state: "archived", reason: "in-code", rule: "Rule b_gone was about a webhook.", removed: { at: ago(3), by: "curator" }, where: "docs/guide.md" })]),
  level("role:*:builder", [rule("be_one")]), level(HERE(project, "reviewer"), [rule("rv_one", { roleId: "reviewer" }), rule("rv_two", { roleId: "reviewer", createdAt: ago(20) })]),
  level(`project:${project}`, [rule("p_mark", { hints: ["sample"] as never, misled: { count: 2, at: ago(1) }, mark: { reasons: ["private", "misled"], at: ago(1), misled: 2 } }), rule("p_one", { createdAt: ago(90) })]),
  level("machine", []),
], curation: { lastAt: ago(0.25), nextAt: ahead(1), newLessons: 0, passes: [pass("pass_same")] }, ...more });

const show = (screen: Mounted, project: string, focusRule?: string) => screen.show(<RulesWindow project={project} focusRule={focusRule} onClose={() => {}} />);
const asked = (reads: Read[], panel: string) => reads.filter(read => read.panel === panel);
const line = (id: string) => `[data-learned-rule="${id}"]`;
const PRESS = " > button";
const LEVEL = (scope: string) => `[data-rules-level="${scope}"]`;
const shown = "[data-rules-layer]:not([hidden])";

/* ---- what is read, and when ---- */

test("the first screen is readable from the overview alone, and a level is read once it comes into view", () => withRules(sample("overview"), async screen => {
  screen.server.hold = read => read.panel !== "overview";
  await show(screen, "overview");
  expect(screen.text("[data-rules-total]")).toContain(en("rulesWindow.inUse", { count: 45 }));
  expect(screen.all("[data-rules-reader]").map(row => row.dataset.rulesReader)).toEqual(["everyone", "builder", "reviewer"]);
  expect(screen.text(`${LEVEL(HERE("overview"))} [data-rules-count]`)).toBe("40");
  expect(screen.text('[data-rules-state="new"]')).toBe(en("rulesWindow.chip.new", { count: 1 }));
  expect(screen.text('[data-rules-state="reworded"]')).toBe(en("rulesWindow.chip.reworded", { count: 1 }));
  expect(screen.text("[data-rules-week-removed]")).toBe(en("rulesWindow.chip.removed", { count: 1 }));
  expect(screen.ids()).toEqual([]);
  /* The first level is in view as the list opens. A short one is whole in its one page: nothing else is asked for before its rules stand there. */
  expect(screen.reads.map(read => `${read.panel}/${read.query.get("target")}`)).toEqual(["overview/null", "rules/project:overview"]);
  screen.server.hold = () => false; await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.reads).toHaveLength(2);
  expect(screen.ids()).toEqual(["p_mark", "p_one"]);
  /* A longer one waits for what stands out in it, so no row moves later. Forty rules can fill a level, so its size is asked for as well. */
  screen.server.hold = read => read.query.get("only") === "reworded";
  await screen.scroll(LEVEL(HERE("overview")));
  expect(screen.all(`${LEVEL(HERE("overview"))} [data-learned-rule]`)).toHaveLength(0);
  screen.server.hold = () => false; await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.reads.slice(2).map(read => `${read.panel}/${read.query.get("only") ?? read.query.get("target")}`)).toEqual([`rules/${HERE("overview")}`, "rules/reworded", `active/${HERE("overview")}`]);
  expect(screen.ids()).toEqual(["p_mark", "p_one", "b_new", "b_worded"]);
  expect(screen.profileCalls).toEqual([]);
}));

test("every page of a long level is read when it is opened, one read at a time and never the whole project", () => withRules(sample("pages"), async screen => {
  screen.server.page = 7;
  await show(screen, "pages"); await screen.scroll();
  expect(asked(screen.reads, "rules").filter(read => read.query.get("target") === HERE("pages") && !read.query.has("only"))).toHaveLength(1);
  await screen.press(`[data-rules-whole="${HERE("pages")}"]`); await screen.settle(60);
  expect(screen.all(`${LEVEL(HERE("pages"))} [data-learned-rule]`)).toHaveLength(40);
  expect(new Set(screen.all(`${LEVEL(HERE("pages"))} [data-learned-rule]`).map(row => row.dataset.learnedRule)).size).toBe(40);
  expect(screen.all(`${LEVEL(HERE("pages"))} [data-rules-month]`).length).toBeGreaterThan(1);
  expect(screen.busiest()).toBe(1);
  expect(screen.reads.every(read => !!read.panel)).toBe(true);
  await screen.press(`[data-rules-whole="${HERE("pages")}"]`);
  expect(screen.all(`${LEVEL(HERE("pages"))} [data-learned-rule]`)).toHaveLength(2);
}));

test("a read slower than a poll is still drawn; a stalled one says so beside Retry, and the press recovers", () => withRules(sample("slow"), async screen => {
  screen.server.hold = () => true;
  await show(screen, "slow");
  expect(screen.$("[data-rules-window-loading]")).not.toBeNull();
  await screen.poll(); await screen.poll();
  expect(screen.reads).toHaveLength(1);
  await screen.expire();
  expect(screen.text("[data-rules-read-failed]")).toContain(en("rulesWindow.failed.rules"));
  await screen.press("[data-rules-retry]");
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.scroll();
  expect(screen.$("[data-rules-read-failed]")).toBeNull();
  expect(screen.ids()).toContain("b_new");
}));

test("a level that cannot be read names itself beside Retry, while the others stay", () => withRules(sample("one-fails"), async screen => {
  screen.server.refuse = read => read.query.get("target") === HERE("one-fails", "reviewer");
  await show(screen, "one-fails"); await screen.scroll();
  const reviewer = LEVEL(HERE("one-fails", "reviewer"));
  expect(screen.text(`${reviewer} [data-rules-read-failed]`)).toContain(en("roleMemory.failed.level"));
  expect(screen.ids()).toContain("b_new");
  screen.server.refuse = () => false;
  await screen.press(`${reviewer} [data-rules-retry]`);
  expect(screen.all(`${reviewer} [data-learned-rule]`)).toHaveLength(2);
}));

test("a rule that changes between two pages is followed without an error or a gap", () => withRules(sample("restless"), async screen => {
  screen.server.page = 7;
  await show(screen, "restless"); await screen.scroll();
  let refused = 0;
  screen.server.hold = read => read.query.has("cursor") && refused === 0 && !!++refused;
  await screen.press(`[data-rules-whole="${HERE("restless")}"]`);
  await screen.open()[0]!.answer(Response.json({}, { status: 400 })); await screen.settle(60);
  expect(screen.$("[data-rules-read-failed]")).toBeNull();
  expect(screen.all(`${LEVEL(HERE("restless"))} [data-learned-rule]`)).toHaveLength(40);
}));

test("another project ends the old read; opened again, the window draws its last reading at once and refreshes behind it", () => withRules(sample("first-project"), async screen => {
  await show(screen, "first-project"); await screen.scroll();
  screen.server.hold = () => true;
  await screen.poll();
  const old = screen.open()[0]!;
  await show(screen, "second-project");
  expect(old.signal.aborted).toBe(true);
  expect(screen.open().map(read => read.project)).toEqual(["second-project"]);
  await show(screen, "first-project");
  expect(screen.text("[data-rules-total]")).toContain("45");
  expect(screen.open().map(read => read.panel)).toEqual(["overview"]);
}));

test("the menu row and the window it opens share one reading, and their totals agree", () => withRules(sample("shared"), async screen => {
  await screen.show(<><LearnedRulesRow project="shared" size="menu" /><LearnedRulesWindowHost /></>);
  expect(screen.text("[data-learned-rules-count]")).toBe(en("roleMemory.total", { count: 45 }));
  await screen.press("[data-learned-rules-open]");
  expect(asked(screen.reads, "overview")).toHaveLength(1);
  expect(screen.text("[data-rules-total]")).toContain("45");
}));

/* ---- finding ---- */

test("a role narrows the list to its own levels, read whole, and leads on to the rules shared by all", () => withRules(sample("whose"), async screen => {
  await show(screen, "whose");
  await screen.press("[data-rules-whose]");
  expect(screen.text('[data-rules-reader-choice="builder"]')).toContain("40");
  /* Escape closes the menu alone. */
  await screen.key("Escape");
  expect(screen.$("[data-rules-whose-menu]")).toBeNull();
  expect(screen.$("[data-rules-window]")).not.toBeNull();
  await screen.press("[data-rules-whose]"); await screen.press('[data-rules-reader-choice="builder"]'); await screen.scroll(); await screen.settle(40);
  expect(screen.all("[data-rules-reader]").map(row => row.dataset.rulesReader)).toEqual(["builder"]);
  expect(screen.ids()).toHaveLength(41);
  await screen.press('[data-rules-link="also-everyone"]');
  expect(screen.all("[data-rules-reader]").map(row => row.dataset.rulesReader)).toEqual(["everyone"]);
}));

test("for one role the row above the list counts that role's own changes and offers no empty one", () => withRules(sample("own-week"), async screen => {
  await show(screen, "own-week"); await screen.scroll();
  const chips = () => screen.all("[data-rules-state], [data-rules-week-removed]").map(chip => chip.textContent);
  const choose = async (reader: string) => { await screen.press("[data-rules-whose]"); await screen.press(`[data-rules-reader-choice="${reader}"]`); await screen.scroll(); };
  const one = (key: "new" | "reworded" | "removed" | "marked") => en(`rulesWindow.chip.${key}`, { count: 1 });
  expect(chips()).toEqual([one("new"), one("reworded"), one("removed"), one("marked")]);
  await choose("reviewer");
  expect(chips()).toEqual([]);
  expect(screen.$("[data-rules-week]")).toBeNull();
  await choose("everyone");
  expect(chips()).toEqual([one("marked")]);
  await choose("builder");
  expect(chips()).toEqual([one("new"), one("reworded")]);
  await screen.press('[data-rules-state="reworded"]');
  expect(screen.ids()).toEqual(["b_worded"]);
  /* The next role has no reworded rule: its whole list opens. */
  await choose("reviewer");
  expect(chips()).toEqual([]);
  expect(screen.ids().length).toBeGreaterThan(0);
  await choose("builder");
  /* A rule removed under a chosen role leaves that role's number at once. */
  await screen.press(line("b_new") + PRESS);
  screen.server.hold = () => true;
  await screen.press('[data-learned-rule-delete="b_new"]');
  expect(chips()).toEqual([one("reworded")]);
}));

test("a state narrows the list, and pressed again gives the whole list back", () => withRules(sample("states"), async screen => {
  await show(screen, "states");
  await screen.press('[data-rules-state="reworded"]');
  expect(screen.ids()).toEqual(["b_worded"]);
  await screen.press('[data-rules-state="marked"]');
  expect(screen.ids()).toEqual(["p_mark"]);
  await screen.press('[data-rules-state="marked"]');
  expect(screen.all("[data-rules-reader]")).toHaveLength(3);
}));

test("the oldest rules come first over every level, a page at a time, also for one role", () => withRules(sample("ages"), async screen => {
  screen.server.page = 6;
  await show(screen, "ages");
  await screen.choose("[data-rules-order]", "oldest");
  expect(screen.ids()[0]).toBe("b_worded");
  expect(screen.ids()).toHaveLength(6);
  await screen.scroll();
  expect(screen.ids()).toHaveLength(12);
  await screen.press("[data-rules-whose]"); await screen.press('[data-rules-reader-choice="builder"]');
  for (let page = 0; page < 8; page++) await screen.scroll();
  const created = new Map(screen.server.view.scopes.flatMap(scope => scope.active).map(held => [held.id, held.createdAt]));
  expect(screen.ids()).toHaveLength(41);
  expect(screen.ids().map(id => created.get(id)!)).toEqual(screen.ids().map(id => created.get(id)!).sort());
  expect(screen.$("[data-rules-more]")).toBeNull();
}));

test("a search answers with rules in use and removed ones, and a removed one opens and can be put back", () => withRules(sample("search"), async screen => {
  await show(screen, "search");
  await screen.type("[data-rules-search]", "webhook");
  expect(screen.text("[data-rules-found]")).toBe(en("rulesWindow.found", { inUse: 0, removed: 1 }));
  await screen.press('[data-left-rule="b_gone"] > button');
  expect(screen.text(`${shown} [data-rule-gone]`)).toContain(en("rulesWindow.reason.in-code"));
  expect(screen.text(`${shown} [data-rule-page]`)).toContain("docs/guide.md");
  await screen.press(`${shown} [data-left-rule-restore="b_gone"]`);
  expect(screen.posts).toEqual([{ action: "restore", ruleId: "b_gone" }]);
  expect(screen.$(`${shown} [data-learned-rule-delete="b_gone"]`)).not.toBeNull();
  await screen.press(`${shown} [data-rules-back]`);
  expect(screen.text("[data-rules-found]")).toBe(en("rulesWindow.found", { inUse: 1, removed: 0 }));
  await screen.type("[data-rules-search]", "nothing like this");
  expect(screen.text("[data-rules-found]")).toBe(en("rulesWindow.found.none", { query: "nothing like this" }));
}));

test("a page without a match is not the end of a list", () => withRules(sample("sparse"), async screen => {
  let pages = 0;
  screen.server.empty = read => read.panel === "changes" && pages++ < 2 ? { items: [], next: "_0" } : null;
  await show(screen, "sparse");
  await screen.press("[data-rules-week-removed]");
  expect(screen.$(`${shown} [data-rule-change]`)).toBeNull();
  await screen.scroll(shown); await screen.scroll(shown);
  expect(screen.ids("data-rule-change")).toEqual(["removed"]);
}));

test("what was searched for stands in no address and in no line a server logs, on the first page, the next and a refused one", () => withRules(sample("quiet-search"), async screen => {
  const lines: string[] = [], write = process.stdout.write;
  process.stdout.write = ((line: string) => { lines.push(line); return true; }) as typeof write;
  try {
    screen.server.page = 6;
    await show(screen, "quiet-search");
    await screen.type("[data-rules-search]", "what to do");
    await screen.scroll();
    expect(screen.ids().length).toBeGreaterThan(6);
    screen.server.refuse = () => true;
    await screen.type("[data-rules-search]", "what else to do");
    expect(screen.$("[data-rules-read-failed]")).not.toBeNull();
    for (const read of screen.reads) logRequests({ method: "POST", url: read.url } as never, { statusCode: 200 } as never, undefined as never, BigInt(0), BigInt(1), undefined, undefined, undefined, undefined);
  } finally { process.stdout.write = write; }
  const searches = screen.reads.filter(read => read.query.has("q"));
  expect(searches.some(read => read.query.has("cursor"))).toBe(true);
  expect(new Set(searches.map(read => read.query.get("list")))).toEqual(new Set(["active", "removed"]));
  expect(lines.length).toBeGreaterThanOrEqual(screen.reads.length);
  for (const line of [...lines, ...screen.reads.map(read => read.url)]) expect(line).not.toMatch(/what|to.do|q=/u);
}));

test("a chip reads the chosen role alone, a page as it is scrolled, and every match is reached under its role", () => {
  const marked = (index: number) => ({ mark: { reasons: ["misled" as const], at: ago(1), misled: 1 }, misled: { count: 1, at: ago(1) }, createdAt: ago(60 + index) });
  const roles = ["builder", "reviewer", "architect"], view = (project: string): SampleView => ({ ...sample(project), scopes: [level(`project:${project}`, [rule("p_one")]), ...roles.map(role => level(HERE(project, role), many(`${role}_`, 25, marked)))] });
  return withRules(view("chip-pages"), async screen => {
    screen.server.page = 10;
    await show(screen, "chip-pages");
    await screen.press("[data-rules-whose]"); await screen.press('[data-rules-reader-choice="reviewer"]'); await screen.scroll();
    const narrowed = () => screen.reads.filter(read => read.query.get("only") === "marked");
    await screen.press('[data-rules-state="marked"]');
    expect(narrowed().map(read => read.query.get("target"))).toEqual([HERE("chip-pages", "reviewer")]);
    expect(screen.text(`${LEVEL(HERE("chip-pages", "reviewer"))} [data-rules-count]`)).toBe("25");
    expect(screen.ids()).toHaveLength(10);
    for (const length of [20, 25, 25]) { await screen.scroll(); expect(screen.ids()).toHaveLength(length); }
    expect([narrowed().length, new Set(screen.ids()).size]).toEqual([3, 25]);
    /* For every role the levels follow each other, and one that has none is not asked about. */
    await screen.press("[data-rules-whose]"); await screen.press('[data-rules-reader-choice=""]');
    for (let page = 0; page < 6; page++) await screen.scroll();
    expect(screen.ids()).toHaveLength(75);
    expect(screen.all("[data-rules-reader]").map(row => row.dataset.rulesReader)).toEqual(["builder", "reviewer", "architect"]);
    expect(narrowed().map(read => read.query.get("target"))).not.toContain("project:chip-pages");
    expect(screen.busiest()).toBe(1);
  });
});

test("rules that left are browsed by the day they left without a question, a page at a time, and one of them comes back", () => {
  const left = Array.from({ length: 14 }, (_, index) => rule(`old${String(index).padStart(2, "0")}`, { state: "archived", reason: "stale", removed: { at: ago(200 + index), by: "server" } }));
  return withRules({ ...sample("browse"), scopes: [level("project:browse", [rule("p_one")], left)] }, async screen => {
    screen.server.page = 6;
    await show(screen, "browse");
    await screen.press('[data-rules-link="feed"]');
    await screen.press(`${shown} [data-rules-link="removed"]`);
    expect(screen.text(`${shown} h3`)).toBe(en("rulesWindow.feed.goneInAll", { count: 14 }));
    expect(screen.ids("data-left-rule")).toHaveLength(6);
    for (let page = 0; page < 3; page++) await screen.scroll(shown);
    expect(screen.ids("data-left-rule")).toEqual(left.map(entry => entry.id));
    expect(asked(screen.reads, "rules").filter(read => read.query.get("list") === "removed").every(read => !read.query.has("q"))).toBe(true);
    await screen.press(`${shown} [data-left-rule="old03"] > button`);
    await screen.press(`${shown} [data-left-rule-restore="old03"]`);
    expect(screen.posts).toEqual([{ action: "restore", ruleId: "old03" }]);
    await screen.press(`${shown} [data-rules-back]`);
    expect(screen.ids("data-left-rule")).not.toContain("old03");
    expect(screen.text(`${shown} h3`)).toBe(en("rulesWindow.feed.goneInAll", { count: 13 }));
  });
});

test("what agents report of a rule reaches the lists and the opened rule at the next poll, and a poll that brings nothing reads no list", () => withRules(sample("reports"), async screen => {
  const held = screen.server.view.scopes.find(scope => scope.scope === "project:reports")!, change = (extra: object) => { held.active = held.active.map(entry => entry.id === "p_mark" ? { ...entry, ...extra } : entry); };
  await show(screen, "reports"); await screen.scroll();
  await screen.press(line("p_mark") + PRESS);
  const doubt = () => screen.text(`${line("p_mark")} [data-rule-doubt]`), before = screen.reads.length;
  await screen.poll();
  expect(screen.reads.slice(before).map(read => read.panel)).toEqual(["overview"]);
  /* One report more: the rule was marked already, so neither its level nor the number of marks moves. */
  change({ misled: { count: 3, at: ago(0) }, mark: { reasons: ["private", "misled"], at: ago(0), misled: 3 }, applied: { count: 7, at: ago(0) } });
  await screen.poll(); await screen.settle();
  expect(doubt()).toContain(en("rulesWindow.doubt.misled.last", { count: 3, when: en("rulesWindow.today") }));
  expect(screen.text(line("p_mark"))).toContain(en("rulesWindow.applied", { when: en("rulesWindow.today"), count: 7 }));
  expect(screen.reads.slice(before).filter(read => read.panel === "rules").map(read => read.query.get("target"))).toEqual(["project:reports"]);
  /* Closed and opened again, on the page of the rule itself. */
  await show(screen, "reports", "p_mark");
  await screen.show(null);
  change({ applied: { count: 8, at: ago(0) } });
  await show(screen, "reports", "p_mark"); await screen.settle();
  expect(screen.text(`${shown} [data-rule-page="p_mark"]`)).toContain(en("rulesWindow.applied", { when: en("rulesWindow.today"), count: 8 }));
}));

test("a rule that is no longer of this week leaves the narrowed list without a write", () => withRules(sample("week-ends"), async screen => {
  await show(screen, "week-ends");
  await screen.press('[data-rules-state="reworded"]');
  expect(screen.ids()).toEqual(["b_worded"]);
  screen.server.view = { ...screen.server.view, now: ahead(24 * 6) };
  await screen.poll(); await screen.settle();
  expect(screen.ids()).toEqual([]);
  expect(screen.text(shown)).toContain(en("rulesWindow.nothing"));
}));

/* ---- one rule ---- */

for (const [name, query] of [["by its id alone", "b_new"], ["in letters of another width", "Ｒｅａｓｏｎ of b_new"]] as const) test(`a rule found ${name} leaves its undo where it stood`, () => withRules(sample(`found-${query.length}`), async screen => {
  /* Its words say nothing of its id. */
  Object.assign(screen.server.view.scopes[0]!.active.find(held => held.id === "b_new")!, { rule: "Name the check before the review.", why: query === "b_new" ? "A gap was found late." : "Reason of b_new." });
  await show(screen, `found-${query.length}`);
  await screen.type("[data-rules-search]", query);
  expect(screen.ids()).toEqual(["b_new"]);
  await screen.press(line("b_new") + PRESS);
  screen.server.hold = () => true;
  await screen.press('[data-learned-rule-delete="b_new"]');
  expect([screen.$(line("b_new")), !!screen.$('[data-rules-undo="b_new"]')]).toEqual([null, true]);
  screen.server.hold = () => false;
  for (const read of screen.open()) await read.answer();
  await screen.settle();
  expect(screen.$('[data-rules-undo="b_new"]')).not.toBeNull();
  await screen.press("[data-rules-undo-button]");
  expect(screen.posts).toEqual([{ action: "delete", ruleId: "b_new" }, { action: "restore", ruleId: "b_new" }]);
  expect(screen.ids()).toEqual(["b_new"]);
}));

test("a text that an import brought follows the rule's own wordings and is compared with none", () => withRules({ ...sample("brought"), scopes: [level("project:brought", [rule("p_two", { createdAt: ago(40), revisedBy: { by: "curator", at: ago(5) }, versions: [
  { id: "vi", rule: "Quite another text from elsewhere.", why: "Another reason.", hints: [], createdAt: ago(90), imported: { at: ago(1) } }, { id: "v1", rule: "Rule p_two said less.", why: "", hints: [], createdAt: ago(40) }] })])] }, async screen => {
  await show(screen, "brought", "p_two"); await screen.settle();
  const life = (id: string) => screen.text(`${shown} [data-rule-wording="${id}"]`), words = ruleWords((key, params) => translate("en", key, params), "en");
  expect(screen.all(`${shown} [data-rule-wording]`).map(row => row.dataset.ruleWording)).toEqual(["p_two", "v1", "vi"]);
  expect(life("v1")).toContain(en("rulesWindow.life.added"));
  expect(life("vi")).toContain(en("rulesWindow.life.imported")); expect(life("vi")).toContain(words.date(ago(1)));
  expect(screen.all(`${shown} [data-rule-wording="v1"] :is(ins, del), ${shown} [data-rule-wording="vi"] :is(ins, del)`)).toHaveLength(0);
}));

test("a rule that was only moved keeps the day of its words, in its row, its chip and its life", () => withRules({ ...sample("moved"), scopes: [level("project:moved", [
  rule("p_moved", { createdAt: ago(40), changedAt: ago(1), revisedBy: { by: "curator", at: ago(1) }, worded: undefined }),
  rule("p_both", { createdAt: ago(40), changedAt: ago(1), revisedBy: { by: "curator", at: ago(1) }, worded: { at: ago(20), by: "agent", roleId: "reviewer" }, versions: [{ id: "v0", rule: "Rule p_both said less.", why: "", hints: [], createdAt: ago(40) }] }),
  rule("p_worded", { createdAt: ago(40), revisedBy: { by: "curator", at: ago(2) } })])] }, async screen => {
  await show(screen, "moved"); await screen.scroll();
  expect(screen.text('[data-rules-state="reworded"]')).toBe(en("rulesWindow.chip.reworded", { count: 1 }));
  await screen.press('[data-rules-state="reworded"]');
  expect(screen.ids()).toEqual(["p_worded"]);
  await screen.press('[data-rules-state="reworded"]'); await screen.press('[data-rules-whole="project:moved"]');
  expect(["p_moved", "p_both", "p_worded"].map(id => screen.$(`${line(id)} [data-rule-state]`)!.dataset.ruleState)).toEqual(["age", "age", "reworded"]);
  await screen.press(line("p_both") + PRESS);
  const present = screen.text(`${line("p_both")} [data-rule-wording="p_both"] .rw-who`), words = ruleWords((key, params) => translate("en", key, params), "en");
  expect(present).toContain(words.whoName("reviewer")); expect(present).toContain(words.date(ago(20)));
}));

test("an opened rule says why, whence, and how often it was applied, and reads its wordings only then", () => withRules(sample("opened"), async screen => {
  screen.server.view.scopes[0]!.active.find(held => held.id === "b_worded")!.tasks = 3;
  Object.assign(screen.server.view.scopes[0]!.active.find(held => held.id === "b_worded")!, { applied: { count: 4, at: ago(1) } });
  await show(screen, "opened"); await screen.scroll();
  expect(asked(screen.reads, "versions")).toHaveLength(0);
  await screen.press(line("b_worded") + PRESS);
  const text = screen.text(line("b_worded"));
  for (const said of ["Reason of b_worded.", en("rulesWindow.applied", { when: en("rulesWindow.yesterday"), count: 4 }), en("rulesWindow.tasks", { count: 3 })]) expect(text).toContain(said);
  expect(asked(screen.reads, "versions")).toHaveLength(1);
  /* The present wording shows what changed in it; the first one is whole. */
  expect(screen.$(`${line("b_worded")} ins`)).not.toBeNull();
  await screen.press(`${line("b_worded")} [data-rule-wording="v1"]`);
  await screen.press('[data-rule-revert="v1"]');
  expect(screen.posts).toEqual([{ action: "revert", ruleId: "v1" }]);
  expect(screen.text(`${line("b_worded")} .rw-text`)).toBe("Rule b_worded said it otherwise.");
}));

test("a rule removed gives its place to the undo and every number moves at once; the undo brings all of it back", () => withRules(sample("remove"), async screen => {
  await show(screen, "remove"); await screen.scroll();
  const count = `${LEVEL(HERE("remove"))} [data-rules-count]`;
  await screen.press(line("b_new") + PRESS);
  screen.server.hold = () => true;
  await screen.press('[data-learned-rule-delete="b_new"]');
  expect(screen.$('[data-rules-undo="b_new"]')).not.toBeNull();
  expect(screen.$(line("b_new"))).toBeNull();
  expect([screen.text(count), screen.text("[data-rules-week-removed]"), screen.$('[data-rules-state="new"]')]).toEqual(["39", en("rulesWindow.chip.removed", { count: 2 }), null]);
  const rows = screen.all(`${LEVEL(HERE("remove"))} .rw-rules > *`);
  expect(rows[0]!.dataset.rulesUndo).toBe("b_new");
  screen.server.hold = () => false;
  for (const read of screen.open()) await read.answer();
  await screen.settle();
  expect(screen.$('[data-rules-undo="b_new"]')).not.toBeNull();
  await screen.press("[data-rules-undo-button]");
  expect(screen.posts).toEqual([{ action: "delete", ruleId: "b_new" }, { action: "restore", ruleId: "b_new" }]);
  expect([screen.text(count), screen.text("[data-rules-week-removed]")]).toEqual(["40", en("rulesWindow.chip.removed", { count: 1 })]);
  expect(screen.$(line("b_new"))).not.toBeNull();
}));

test("the undo stays until the next press", () => withRules(sample("next-press"), async screen => {
  await show(screen, "next-press"); await screen.scroll();
  await screen.press(line("b_new") + PRESS); await screen.press('[data-learned-rule-delete="b_new"]');
  await screen.press(line("b_worded") + PRESS);
  expect(screen.$("[data-rules-undo]")).toBeNull();
}));

for (const refused of ["b_new", "b_worded"]) test(`of two removals sent together, the refused one comes back alone and says so (${refused})`, () => withRules(sample(`refused-${refused}`), async screen => {
  const waits: Record<string, (refuse: boolean) => void> = {};
  screen.server.refusePress = ({ ruleId }) => new Promise(resolve => { waits[ruleId] = resolve; });
  await show(screen, `refused-${refused}`); await screen.scroll();
  for (const id of ["b_new", "b_worded"]) { await screen.press(line(id) + PRESS); await screen.press(`[data-learned-rule-delete="${id}"]`); }
  const count = `${LEVEL(HERE(`refused-${refused}`))} [data-rules-count]`;
  expect(screen.text(count)).toBe("38");
  screen.server.hold = read => read.panel === "overview";
  waits[refused]!(true); await screen.settle();
  expect(screen.$("[data-rules-save-failed]")).not.toBeNull();
  expect(screen.$(line(refused))).not.toBeNull();
  waits[refused === "b_new" ? "b_worded" : "b_new"]!(false); await screen.settle();
  expect(screen.text(count)).toBe("39");
  expect(screen.$(line(refused === "b_new" ? "b_worded" : "b_new"))).toBeNull();
}));

test("a link opens its rule at once, in use or removed, with one way back to the rules", () => withRules(sample("link"), async screen => {
  await show(screen, "link", "b_gone");
  expect(screen.reads.map(read => read.panel)).toEqual(["overview", "rule"]);
  expect(screen.$(`${shown} [data-rule-page="b_gone"] [data-rule-gone]`)).not.toBeNull();
  await screen.press(`${shown} [data-rules-back]`);
  expect(screen.$(shown)!.dataset.rulesLayer).toBe("rules");
}));

test("a link that cannot be read, and one to a rule that is gone, both say so", () => withRules(sample("lost-link"), async screen => {
  screen.server.refuse = read => read.panel === "rule";
  await show(screen, "lost-link", "nowhere");
  expect(screen.text(`${shown} [data-rules-read-failed]`)).toContain(en("roleMemory.failed.linked"));
  screen.server.refuse = () => false;
  await screen.press(`${shown} [data-rules-retry]`);
  expect(screen.text(shown)).toContain(en("rulesWindow.rule.gone"));
}));

test("public rules are read only", () => withRules({ ...sample("swarm"), scopes: [...sample("swarm").scopes, level("swarm:builder", [rule("sw_one", { stageId: "release" })])] }, async screen => {
  await show(screen, "swarm"); await screen.scroll();
  await screen.press(line("sw_one") + PRESS);
  expect(screen.text(line("sw_one"))).toContain(en("roleMemory.swarmPublic"));
  expect(screen.$(`${line("sw_one")} [data-learned-rule-delete]`)).toBeNull();
  /* What is new, reworded or doubtful is asked of the learned rules alone. */
  await screen.press('[data-rules-state="reworded"]');
  expect(screen.ids()).toEqual(["b_worded"]);
}));

test("a level says how full it is only near its limit", () => withRules({ ...sample("size"), scopes: [level(HERE("size"), many("f", 40), [], { chars: 13_050 }), level("project:size", many("g", 40), [], { chars: 9_000 }), level("machine", [rule("m_one")])] }, async screen => {
  await show(screen, "size"); await screen.scroll();
  expect(screen.all("[data-rules-size]").map(row => row.textContent)).toEqual([en("rulesWindow.size", { percent: 87 })]);
  /* A level too small to be near its limit is not asked about. */
  expect(asked(screen.reads, "active").map(read => read.query.get("target"))).toEqual(["project:size", HERE("size")]);
}));

/* ---- marks ---- */

test("a marked rule says what is doubtful and that the curator decides; after the decision its line stands there instead", () => withRules(sample("marks"), async screen => {
  await show(screen, "marks"); await screen.scroll();
  expect(screen.text('[data-rules-state="marked"]')).toBe(en("rulesWindow.chip.marked", { count: 1 }));
  await screen.press(line("p_mark") + PRESS);
  const doubt = screen.text(`${line("p_mark")} [data-rule-doubt]`);
  /* Each doubt and the curator stand there once: neither beside the rule nor in a row of their own. */
  const said = (text: string) => screen.text(line("p_mark")).split(text).length - 1;
  expect(doubt).toContain(en("rulesWindow.doubt.misled.last", { count: 2, when: en("rulesWindow.yesterday") }));
  expect([said(en("rulesWindow.doubt.private")), said(en("rulesWindow.doubt.misled", { count: 2 })), said(en("rulesWindow.fact.misled")), said(en("rulesWindow.doubt.row"))]).toEqual([1, 1, 1, 0]);
  expect(doubt).toContain(en("rulesWindow.doubt.next", { next: "" }).split(":")[0]!);
  /* The curator has been: the mark is gone and its reason stays. */
  const held = screen.server.view.scopes.find(scope => scope.scope === "project:marks")!;
  held.revision++;
  held.active = held.active.map(entry => entry.id === "p_mark" ? { ...rule("p_mark"), check: { at: ago(0), decision: "keep", why: "Names no real client." } } : entry);
  await screen.poll(); await screen.settle();
  expect(screen.$('[data-rules-state="marked"]')).toBeNull();
  expect(screen.$(`${line("p_mark")} [data-rule-doubt]`)).toBeNull();
  expect(screen.text(`${line("p_mark")} [data-rule-check="keep"]`)).toBe(`${en("rulesWindow.checked.keep", { when: en("rulesWindow.today") })} Names no real client.`);
  /* A rewording is told beside the rule and in its life, so the decision is its reason alone. */
  held.revision++;
  held.active = held.active.map(entry => entry.id === "p_mark" ? { ...rule("p_mark"), revisedBy: { by: "curator", at: ago(0) }, check: { at: ago(0), decision: "reword", why: "It named a real client." } } : entry);
  await screen.poll(); await screen.settle();
  expect(screen.text(`${line("p_mark")} [data-rule-check="reword"]`)).toBe("It named a real client.");
}));

test("in every order a marked rule says that the curator will check it, beside whose rule it is", () => withRules(sample("marks-by-age"), async screen => {
  await show(screen, "marks-by-age");
  await screen.choose("[data-rules-order]", "oldest");
  for (let page = 0; page < 4; page++) await screen.scroll();
  const state = screen.text(`${line("p_mark")} [data-rule-state="doubt"]`);
  expect(state).toContain(en("rulesWindow.doubt.row"));
  expect(state).toContain(en("rulesWindow.shared"));
}));

test("the oldest wording still kept is called a rewording when it was one", () => withRules({ ...sample("author"), scopes: [level("project:author", [rule("p_back", { revisedBy: { by: "operator", at: ago(1), revertedTo: "v0" }, versions: [{ id: "v1", rule: "Rule p_back as the curator put it.", why: "", hints: [], createdAt: ago(60), revisedBy: { by: "curator", at: ago(2) } }] })])] }, async screen => {
  await show(screen, "author", "p_back"); await screen.settle();
  const life = screen.text(`${shown} [data-rule-versions]`);
  expect(life).toContain(`${en("rulesWindow.curator")} ${en("rulesWindow.life.reworded")}`);
  expect(life).not.toContain(en("rulesWindow.life.added"));
}));

test("rules that stand idle stay readable: a pause leads to Settings, a switched-off installation does not, and the curator rests", async () => {
  const settings: unknown[] = [];
  dom.addEventListener("delegatus:open-settings-window", event => { settings.push((event as unknown as CustomEvent).detail); });
  for (const [project, pausedBy] of [["paused", "memorySource"], ["off", undefined]] as const) await withRules(sample(project, { enabled: false, ...(pausedBy ? { pausedBy } : {}) }), async screen => {
    await show(screen, project); await screen.scroll();
    expect(screen.text("[data-rules-total]")).toContain(en("rulesWindow.idle", { count: 45 }));
    expect(screen.ids()).toContain("b_new");
    expect(!!screen.$("[data-rules-settings]")).toBe(!!pausedBy);
    await screen.press(line("p_mark") + PRESS);
    expect(screen.text("[data-rule-doubt]")).toContain(en("rulesWindow.doubt.rests"));
    if (pausedBy) await screen.press("[data-rules-settings]");
  });
  expect(settings).toMatchObject([{ section: "memory" }]);
});

/* ---- the feed ---- */

const change = (id: string, did: PanelChange["did"], extra: Partial<PanelChange> = {}): PanelChange => ({ did, at: ago(1), by: "curator", scope: "machine", id, state: "active", rule: `Rule ${id} says what to do.`, why: `Reason of ${id}.`, ...extra });
const withRun = (project: string): SampleView => ({ ...sample(project), runs: { pass_big: Array.from({ length: 9 }, (_, index) => change(`b${String(index).padStart(2, "0")}`, index < 6 ? "reworded" : "removed", index < 6 ? { before: { rule: "Before.", why: "" } } : { reason: "stale" })) },
  curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: [pass("pass_failed", { state: "failed", failure: "timed-out", claimedAt: ago(0.5), endedAt: ago(0.4) }), pass("pass_same"), pass("pass_big", { counts: { ...pass("x").counts, changed: 9 } })] } });

test("the feed tells each change and each run once, and a run's rules past the first two are read when asked for", () => withRules(withRun("feed"), async screen => {
  screen.server.page = 5;
  await show(screen, "feed");
  await screen.press('[data-rules-link="feed"]');
  for (let page = 0; page < 14; page++) await screen.scroll(shown);
  expect(screen.ids("data-curation-pass")).toEqual(["pass_failed", "pass_big"]);
  expect(screen.text('[data-curation-pass="pass_failed"]')).toContain(en("roleMemory.failure.timedOut"));
  const changes = screen.all(`${shown} [data-rule-change]`).map(row => `${row.dataset.ruleChange}/${row.dataset.ruleId}`);
  expect(new Set(changes).size).toBe(changes.length);
  expect(changes).toEqual(expect.arrayContaining(["added/b_new", "reworded/b_worded", "removed/b_gone"]));
  await screen.press('[data-curation-pass="pass_big"] > button');
  expect(screen.ids("data-run-rule")).toHaveLength(4);
  expect(asked(screen.reads, "run")).toHaveLength(0);
  await screen.press('[data-run-rest="reworded"]'); await screen.settle(40);
  expect(screen.all('[data-run-group="reworded"] [data-run-rule]')).toHaveLength(5);
  await screen.scroll(`${shown} [data-run-group="reworded"]`);
  expect(screen.all('[data-run-group="reworded"] [data-run-rule]')).toHaveLength(6);
  expect(screen.busiest()).toBe(1);
}));

test("the feed counts what happened and leaves a zero out, and on a phone the curator stands above what is gone alone", () => withRules(withRun("counts"), async screen => {
  await show(screen, "counts");
  expect(screen.text('[data-rules-link="feed"] .rw-value')).toBe("1");
  await screen.press('[data-rules-link="feed"]');
  expect(screen.text(`${shown} .rw-lead h3`)).toBe(en("rulesWindow.feed.week", { changes: [en("rulesWindow.chip.new", { count: 1 }), en("rulesWindow.chip.reworded", { count: 1 }), en("rulesWindow.feed.gone", { count: 1 })].join(", ") }));
  expect(screen.$(`${shown} [data-curator]`)).toBeNull();
  await screen.choose(`${shown} [data-rules-kind]`, "removed");
  expect(screen.$(`${shown} [data-curator]`)).not.toBeNull();
}, true));

test("a week without changes says so once and shows no zero", () => withRules({ ...sample("still"), scopes: [level("project:still", [rule("p_one")])], curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: [pass("pass_late", { state: "failed", failure: "timed-out" })] } }, async screen => {
  await show(screen, "still"); await screen.scroll();
  expect(screen.$("[data-rules-week]")).toBeNull();
  expect(screen.$('[data-rules-link="feed"] .rw-value')).toBeNull();
  await screen.press('[data-rules-link="feed"]');
  expect(screen.text(`${shown} .rw-lead h3`)).toBe(en("rulesWindow.feed.quiet"));
  expect(screen.text("[data-curator]")).not.toContain(en("rulesWindow.curator.same"));
  await screen.choose(`${shown} [data-rules-kind]`, "removed");
  expect(screen.text(`${shown} .rw-lead h3`)).toBe(en("rulesWindow.feed.noneGone"));
}));

test("Ukrainian names the role a rule is for in the right case, and a role of its own as it calls itself", () => {
  const words = ruleWords((key, params) => translate("uk", key, params), "uk"), level = (scope: string) => words.forWhom(levelOf(scope));
  expect(words.did(change("b01", "removed", { scope: "role:garden:builder" }), "curator")).toBe("прибрав правило для\u00a0Білдера");
  expect(words.did(change("b01", "added", { scope: "machine" }), "reviewer")).toBe("додав правило, спільне для всіх у кожному проєкті");
  expect([level("role:garden:reviewer"), level("role:*:builder"), level("role:garden:gardener")]).toEqual(["Для\u00a0Рев'юера", "Для\u00a0Білдера в усіх проєктах", "Для\u00a0ролі «gardener»"]);
  /* Every role the product ships has its own form. */
  for (const role of ROLE_DEFAULTS) expect({ role: role.id, named: level(`role:garden:${role.id}`).includes("ролі «") }).toEqual({ role: role.id, named: false });
});

test("a run is undone from the feed, and says how many rules it left as they were", () => withRules(withRun("undo-run"), async screen => {
  await show(screen, "undo-run");
  await screen.press("[data-rules-week-removed]");
  await screen.press('[data-curation-pass="pass_big"] > button');
  screen.server.view = { ...screen.server.view, curation: { ...screen.server.view.curation!, passes: screen.server.view.curation!.passes.map(held => held.id === "pass_big" ? { ...held, skipped: ["b01", "b02"] } : held) } };
  await screen.press('[data-curation-undo="pass_big"]'); await screen.settle();
  expect(screen.posts).toEqual([{ action: "revert-pass", ruleId: "pass_big" }]);
  expect(screen.$('[data-curation-undo="pass_big"]')).toBeNull();
  expect(screen.text("[data-curation-skipped]")).toBe(en("rulesWindow.run.skipped", { count: 2 }));
}));

test("the feed reads a page of what happened, however many runs broke off before it, and the oldest is reached", () => {
  const broken = Array.from({ length: 40 }, (_, index) => pass(`broken${String(index).padStart(2, "0")}`, { state: "failed", failure: "timed-out", claimedAt: ago(20 + index), endedAt: ago(20 + index) }));
  return withRules({ ...sample("broken-runs"), scopes: [level("project:broken-runs", [rule("p_one", { createdAt: ago(300) })])], curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: broken } }, async screen => {
    screen.server.page = 10;
    await show(screen, "broken-runs"); await screen.press('[data-rules-link="feed"]');
    for (let poll = 0; poll < 3; poll++) await screen.poll();
    expect(asked(screen.reads, "changes")).toHaveLength(1);
    expect(asked(screen.reads, "passes")).toHaveLength(0);
    for (let page = 0; page < 6; page++) await screen.scroll(shown);
    expect(screen.ids("data-curation-pass")).toEqual(broken.map(held => held.id));
  });
});

test("a run that only kept marked rules, or changed their order alone, says so and can be undone; one that changed nothing is only counted", () => withRules({ ...sample("kept-run"),
  runs: { pass_kept: [change("p_one", "kept", { note: "The reports misread it." })] }, reordered: ["pass_order"],
  curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: [pass("pass_order", { claimedAt: ago(1) }), pass("pass_kept", { claimedAt: ago(2) }), pass("pass_same", { claimedAt: ago(3) })] } }, async screen => {
  await show(screen, "kept-run"); await screen.press('[data-rules-link="feed"]');
  expect(screen.ids("data-curation-pass")).toEqual(["pass_order", "pass_kept"]);
  expect(screen.text('[data-curation-pass="pass_order"]')).toContain(en("rulesWindow.run.reordered"));
  expect(screen.text('[data-curation-pass="pass_kept"]')).toContain(en("rulesWindow.run.kept", { count: 1 }));
  expect(screen.text("[data-curator]")).toContain(`${en("rulesWindow.curator.same")}1`);
  await screen.press('[data-curation-pass="pass_kept"] > button');
  expect(screen.text('[data-run-group="kept"]')).toContain("The reports misread it.");
  for (const id of ["pass_kept", "pass_order"]) {
    if (id === "pass_order") await screen.press('[data-curation-pass="pass_order"] > button');
    await screen.press(`[data-curation-undo="${id}"]`); await screen.settle();
    expect(screen.$(`[data-curation-undo="${id}"]`)).toBeNull();
  }
  expect(screen.posts.map(post => post.ruleId)).toEqual(["pass_kept", "pass_order"]);
}));

for (const locale of ["en", "uk"] as const) for (const phone of [false, true]) test(`a rule the curator reworded shows its reason beside the changed words, among the first two and among the rest (${locale}, ${phone ? "phone" : "desktop"})`, () => {
  setLocale(locale);
  const project = `reasons-${locale}-${phone}`, changes = Array.from({ length: 5 }, (_, index) => change(`b0${index}`, "reworded", { before: { rule: `Rule b0${index} said it otherwise.`, why: "" }, ...(index === 4 ? {} : { note: `Reason ${index} of the curator.` }) }));
  return withRules({ ...sample(project), runs: { pass_big: changes }, curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: [pass("pass_big")] } }, async screen => {
    await show(screen, project); await screen.press('[data-rules-link="feed"]');
    await screen.press('[data-curation-pass="pass_big"] > button');
    const said = () => screen.all('[data-run-group="reworded"] [data-run-rule]').map(row => [row.querySelectorAll("ins, del").length > 0, row.querySelector("small")!.textContent]);
    expect(said()).toEqual([0, 1].map(index => [true, `Reason ${index} of the curator.`]));
    await screen.press('[data-run-rest="reworded"]'); await screen.settle(40);
    /* The rule's own reason is never given for the curator's. */
    expect(said()).toEqual([...[0, 1, 2, 3].map(index => [true, `Reason ${index} of the curator.`]), [true, ""]]);
  }, phone);
});

for (const locale of ["en", "uk"] as const) test(`a moved rule names the level it left and the one it is at, among the first two and among the rest (${locale})`, () => {
  setLocale(locale);
  const project = `places-${locale}`, here = HERE(project), all = "role:*:builder", say = (key: MessageKey, params?: Record<string, string>) => translate(locale, key, params);
  const places: [string | null, string | null][] = [[here, all], [null, "machine"], [`project:${project}`, here], [all, null]];
  return withRules({ ...sample(project), runs: { pass_big: places.map(([from, to], index) => change(`b0${index}`, "moved", { from, to, ...(index ? {} : { note: "Every project needs it." }) })) }, curation: { lastAt: ago(1), nextAt: null, newLessons: 0, passes: [pass("pass_big")] } }, async screen => {
    await show(screen, project); await screen.press('[data-rules-link="feed"]');
    await screen.press('[data-curation-pass="pass_big"] > button');
    const words = ruleWords((key, params) => translate(locale, key, params), locale), name = (scope: string | null) => scope ? words.levelName(levelOf(scope)) : say("rulesWindow.elsewhere");
    const wanted = places.map(([from, to], index) => `${say("rulesWindow.wasAndIs", { from: name(from), to: name(to) })}${index ? "" : ". Every project needs it."}`);
    const said = () => screen.all('[data-run-group="moved"] [data-run-rule] small').map(row => row.textContent);
    expect(said()).toEqual(wanted.slice(0, 2));
    await screen.press('[data-run-rest="moved"]'); await screen.settle(40);
    expect(said()).toEqual(wanted);
    expect(name(here)).not.toBe(name(all));
  });
});

/* Midnight, and the days when the clocks go forward and back where this runs. */
const zone = process.env.TZ;
for (const [name, at] of [["noon", "2026-10-14T12:00:00"], ["midnight", "2026-10-14T00:00:00"], ["just after midnight", "2026-10-14T00:20:00"], ["the day after the clocks went forward", "2026-03-30T00:30:00"], ["the day the clocks go forward", "2026-03-29T12:00:00"],
  ["the day the clocks go back", "2026-10-25T12:00:00"], ["the day after the clocks went back", "2026-10-26T00:30:00"]] as const) test(`days are told as the reader counts them: ${name}`, async () => {
  process.env.TZ = "Europe/Kyiv";
  const back = clockAt(new Date(at)), project = `clock-${at}`;
  try {
    await withRules({ ...sample(project), scopes: [level(`project:${project}`, [rule("today", { createdAt: ago(0) }), rule("yesterday", { createdAt: ago(1) }), rule("week", { createdAt: ago(6) }), rule("older", { createdAt: ago(8) })])] }, async screen => {
      await show(screen, project); await screen.press(`[data-rules-whole="project:${project}"]`);
      const words = ruleWords((key, params) => translate("en", key, params), "en"), state = (id: string) => screen.text(`${line(id)} .rw-status, ${line(id)} .rw-age`);
      expect([state("today"), state("yesterday")]).toEqual(["today", "yesterday"].map(when => en("rulesWindow.state.new", { when: en(`rulesWindow.${when as "today"}`) })));
      expect(state("week")).toBe(en("rulesWindow.state.new", { when: words.date(ago(6)) }));
      expect(screen.text('[data-rules-state="new"]')).toBe(en("rulesWindow.chip.new", { count: 3 }));
      await screen.press('[data-rules-link="feed"]');
      expect(screen.all(`${shown} .rw-day > h4`).slice(0, 2).map(day => day.textContent)).toEqual([words.day(ago(0)), words.day(ago(1))]);
      expect(words.day(ago(1))).toBe(words.sentence(en("rulesWindow.yesterday")));
    });
  } finally { back(); if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});

test("another project's run offers no undo here", () => withRules(withRun("foreign"), async screen => {
  screen.server.empty = read => {
    if (read.panel !== "changes") return null;
    const run = { ...pass("theirs"), skippedCount: 0, own: false, groups: { reworded: { count: 1, items: [change("b01", "reworded")] } } };
    return { items: [{ kind: "run", at: ago(1), run }], next: null };
  };
  await show(screen, "foreign"); await screen.press('[data-rules-link="feed"]');
  await screen.press('[data-curation-pass="theirs"] > button');
  expect(screen.$("[data-curation-undo]")).toBeNull();
  expect(screen.text('[data-curation-pass="theirs"]')).toContain(en("rulesWindow.run.elsewhere"));
}));

test("what a person removed is put back from the feed, whatever else is on screen", () => withRules({ ...sample("put-back"), scopes: [level("project:put-back", [rule("p_one")], [rule("p_mine", { state: "archived", reason: "deleted", removed: { at: ago(1), by: "operator" } })])] }, async screen => {
  await show(screen, "put-back"); await screen.scroll();
  await screen.press("[data-rules-week-removed]");
  await screen.press('[data-left-rule-restore="p_mine"]');
  expect(screen.posts).toEqual([{ action: "restore", ruleId: "p_mine" }]);
  expect(screen.$('[data-left-rule-restore="p_mine"]')).toBeNull();
  await screen.press(`${shown} [data-rules-back]`);
  expect(screen.ids().sort()).toEqual(["p_mine", "p_one"]);
}));

/* ---- topics and the description ---- */

const written = { overall: { scope: "overall", createdAt: ago(9), durationMs: 1, model: "claude-opus-5-6", promptVersion: 1, stale: true, answer: { headline: "Careful builders", text: "They check first.", topics: [{ title: "Proof", text: "How it is checked.", ruleIds: ["b_new", "p_one"] }] } }, stale: true, changes: { added: 4, rewritten: 0, removed: 0 } };

test("the description is read on its own page, never paid for by opening it, and its topics lead to their rules", () => withRules(sample("about"), async screen => {
  screen.server.profile = written;
  await show(screen, "about");
  expect(screen.profileCalls).toEqual([]);
  await screen.press('[data-rules-link="about"]');
  expect(screen.profileCalls).toEqual(["GET"]);
  const said = screen.text("[data-rules-description]");
  for (const words of ["Careful builders", "Opus 5.6", en("rulesWindow.about.since", { count: 4 }), en("rulesWindow.about.people")]) expect(said).toContain(words);
  expect(screen.$(`${shown} [role=alert]`)).toBeNull();
  await screen.press('[data-rules-link="topic-0"]');
  expect(screen.ids().sort()).toEqual(["b_new", "p_one"]);
  /* A topic's only rule in a level leaves its undo where it stood. */
  await screen.press(line("b_new") + PRESS); await screen.press('[data-learned-rule-delete="b_new"]');
  expect(screen.$(`${shown} [data-rules-reader="builder"] [data-rules-undo="b_new"]`)).not.toBeNull();
}));

test("while a model writes, one line says so and there is nothing to press", () => withRules(sample("about-writes"), async screen => {
  screen.server.profile = { run: { state: "running", startedAt: ago(0), errors: [] } };
  await show(screen, "about-writes"); await screen.press('[data-rules-link="about"]');
  expect(screen.text("[data-rules-description]")).toBe(`${en("rulesWindow.about.title")}${en("rulesWindow.about.running")}`);
  expect(screen.$("[data-profile-summarize]")).toBeNull();
}));

test("a description that cannot be read says so and offers to try again without paying", () => withRules(sample("about-fails"), async screen => {
  screen.server.profile = 500;
  await show(screen, "about-fails"); await screen.press('[data-rules-link="about"]');
  expect(screen.$("[data-rules-description] [role=alert]")).not.toBeNull();
  expect(screen.profileCalls).toEqual(["GET"]);
}));

test("a topic whose rules cannot be read names itself", () => withRules(sample("topic-fails"), async screen => {
  screen.server.profile = written; screen.server.refuse = read => read.panel === "rule";
  await show(screen, "topic-fails"); await screen.press('[data-rules-link="about"]'); await screen.press('[data-rules-link="topic-0"]');
  expect(screen.text(`${shown} [data-rules-read-failed]`)).toContain(en("roleMemory.failed.topic"));
}));

/* ---- the window itself ---- */

test("a project without rules says so once and offers no description to pay for", () => withRules({ ...sample("bare"), scopes: [level("project:bare", []), level("machine", [])] }, async screen => {
  await show(screen, "bare");
  expect(screen.$("[data-rules-empty]")).not.toBeNull();
  /* No zero, and no control that has nothing to act on. */
  for (const idle of ["[data-rules-search]", "[data-rules-whose]", "[data-rules-order]", "[data-rules-week]"]) expect({ idle, shown: !!screen.$(idle) }).toEqual({ idle, shown: false });
  expect(screen.text("[data-rules-window]")).not.toMatch(/\d/);
  expect(screen.$('[data-rules-link="feed"]')).not.toBeNull();
  await screen.press('[data-rules-link="about"]');
  expect(screen.$("[data-profile-summarize]")).toBeNull();
}));

for (const phone of [false, true]) test(`going back returns to what opened the page (${phone ? "phone" : "desktop"})`, () => withRules(sample(`back-${phone}`), async screen => {
  await show(screen, `back-${phone}`); await screen.scroll();
  await screen.press(line("b_worded") + PRESS);
  await screen.press('[data-rules-link="feed"]');
  expect((document.activeElement as HTMLElement).hasAttribute("data-rules-back")).toBe(true);
  await screen.press(`${shown} [data-rules-back]`);
  expect((document.activeElement as HTMLElement).dataset.rulesLink).toBe("feed");
  /* What was open stays open. */
  expect(screen.$(`${line("b_worded")}[data-open]`)).not.toBeNull();
}, phone));

test("the window is a modal: Escape closes it once", () => withRules(sample("modal"), async screen => {
  let closed = 0;
  await screen.show(<RulesWindow project="modal" onClose={() => { closed++; }} />);
  expect(screen.$("[data-rules-window]")!.contains(document.activeElement)).toBe(true);
  await screen.key("Escape");
  expect(closed).toBe(1);
}));

test("every state of a rule and of a run has its words in both languages", () => {
  const reasons = ["merged", "task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "problem", "budget", "deleted", "rewritten", "undone"];
  const did = ["added", "reworded", "removed", "restored", "joined", "moved", "split", "kept"];
  const keys = [...reasons.map(reason => `rulesWindow.reason.${reason}`), ...did.flatMap(verb => [`rulesWindow.did.${verb}`, `rulesWindow.did.you.${verb}`, `rulesWindow.group.${verb}`, `rulesWindow.run.${verb}`]),
    "rulesWindow.checked.keep", "rulesWindow.run.reread", "rulesWindow.run.reordered", ...["typed", "voice", "clicked"].map(author => `rulesWindow.origin.${author}`)];
  for (const locale of ["en", "uk"] as const) for (const key of keys) expect(translate(locale, key as MessageKey)).not.toBe(key);
});
