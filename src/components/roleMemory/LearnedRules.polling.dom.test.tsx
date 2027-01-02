import { soloReader } from "@/test-helpers/soloReader";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { RoleMemoryProjectView, RuleView, ScopeView } from "@/lib/memory/roleTypes";
import { RulesWindow } from "./LearnedRules";
import { LearnedRulesRow, LearnedRulesWindowHost } from "./rulesEntry";
import { pressedView, rolePanelAnswer } from "./rolePanel.fixture";

/* How the window reads: bounded pages, one at a time per project, over a
   server that holds a reading until the test lets it go. */

soloReader();
const dom = new Window({ url: "http://localhost/" });
/** Lines that wait to come into view; `scroll` brings all of them there. */
const waiting = new Set<() => void>();
class Observer {
  private run: () => void;
  constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.run = () => callback([{ isIntersecting: true }]); }
  observe() { waiting.add(this.run); }
  disconnect() { waiting.delete(this.run); }
}
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, CustomEvent: dom.CustomEvent, IntersectionObserver: Observer });
dom.HTMLElement.prototype.scrollIntoView = () => {};
installActEnv();
beforeEach(() => setLocale("en"));
afterAll(() => dom.happyDOM.close());

const en = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const AT = "2026-01-01T00:00:00.000Z";
const rule = (id: string, extra: Partial<RuleView> = {}): RuleView => ({ id, rule: `Rule ${id}.`, why: "A slow read still contains useful rules.",
  state: "active", hints: [], roleId: null, fixRound: false, stageId: "build", fresh: false, createdAt: AT, changedAt: AT, ...extra });
const many = (prefix: string, count: number, extra: Partial<RuleView> = {}) => Array.from({ length: count }, (_, index) => rule(`${prefix}${index}`, extra));
const level = (scope: string, kind: ScopeView["kind"], active: RuleView[], left: RuleView[] = []): ScopeView => ({ scope, kind, roleId: kind === "role" ? "builder" : null,
  revision: 1, chars: 40, bound: 12000, addedToday: 0, active, left });
const pass = (id: string) => ({ id, state: "succeeded" as const, claimedAt: AT, endedAt: AT, failure: null, counts: { calls: 1, changed: 1, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 1, restored: 0 } });
const rules = (project: string): RoleMemoryProjectView => ({ project, enabled: true, scopes: [
  level(`role:${project}:builder`, "role", many("b", 3)), level(`project:${project}`, "project", [rule("r_kept", { rule: "Retain the first completed rules reading." })]), level("machine", "machine", []),
], curation: { lastAt: AT, nextAt: "2026-01-02T00:00:00.000Z", newLessons: 0, passes: [] } });

interface Read { panel: string | null; target: string; cursor: string; project: string; signal: AbortSignal; answer: (response?: Response) => Promise<void> }
interface Screen {
  /** Every GET of the rules, in order, and those not answered yet. */
  reads: Read[]; open: () => Read[]; profileReads: () => number; posts: { action: string; ruleId: string }[]; busiest: () => number;
  server: { view: RoleMemoryProjectView; hold: (read: Read) => boolean; page: number; refuse: (read: Read) => boolean; topic: string[] };
  settle: () => Promise<void>; poll: () => Promise<void>; expire: () => Promise<void>; scroll: () => Promise<void>;
  show: (element: React.ReactNode) => Promise<void>; press: (selector: string) => Promise<void>; toggle: (selector: string) => Promise<void>;
  $: (selector: string) => HTMLElement | null; text: (selector: string) => string; ids: (attr?: string) => string[];
}

async function withServer(view: RoleMemoryProjectView, check: (screen: Screen) => Promise<void>) {
  const original = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const intervals = new Map<unknown, { delay?: number; run: () => void }>(), limits = new Map<unknown, () => void>();
  globalThis.setInterval = ((run: () => void, delay?: number) => { const id = {}; intervals.set(id, { delay, run }); return id; }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => { intervals.delete(id); }) as typeof clearInterval;
  /* The read's own limit runs when the test says so. */
  globalThis.setTimeout = ((run: () => void, delay?: number) => {
    if (delay !== 60_000) return original.setTimeout(run, delay);
    const id = {}; limits.set(id, run); return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => { if (!limits.delete(id)) original.clearTimeout(id as never); }) as typeof clearTimeout;
  const reads: Read[] = [], pending = new Set<Read>(), posts: Screen["posts"] = [];
  const server: Screen["server"] = { view, hold: () => false, page: 32, refuse: () => false, topic: [] };
  let busiest = 0, profileReads = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/memory-profile") return Response.json({ state: "none", profile: null, pausedBy: null });
    if (url.pathname === "/api/role-memory/profile") {
      profileReads++;
      const scope = `project:${server.view.project}`;
      return Response.json({ project: server.view.project, locale: "en", enabled: true, model: "sample", ruleCount: 1, changes: { added: 0, rewritten: 0, removed: 0 }, stale: false, run: null,
        overall: server.topic.length ? { scope: "overall", createdAt: AT, durationMs: 1, model: "sample", promptVersion: 1, stale: false,
          answer: { headline: "Saved project overview", text: "Read the saved overview.", topics: [{ title: "Saved rule topic", text: "A known rule.", ruleIds: server.topic }] } } : null,
        slices: server.topic.length ? [{ scope, kind: "project", roleId: null, acrossProjects: false, count: 1, summary: null }] : [] });
    }
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { action: string; ruleId: string };
      posts.push({ action: body.action, ruleId: body.ruleId });
      server.view = body.action === "revert-pass" ? { ...server.view, curation: { ...server.view.curation!, passes: server.view.curation!.passes.map(held => held.id === body.ruleId ? { ...held, revertedAt: AT } : held) } }
        : pressedView(server.view, body.action, body.ruleId);
      return Response.json({ rule: { id: body.ruleId } });
    }
    const query = url.searchParams, signal = init!.signal!;
    return await new Promise<Response>((resolve, reject) => {
      const read: Read = { panel: query.get("panel"), target: query.get("target") ?? "", cursor: query.get("cursor") ?? "", project: query.get("project")!, signal,
        answer: async (response) => { await act(async () => { pending.delete(read); resolve(response ?? rolePanelAnswer(server.view, String(input), server.page)); await new Promise(done => original.setTimeout(done, 5)); }); } };
      reads.push(read); pending.add(read);
      busiest = Math.max(busiest, [...pending].filter(other => other.project === read.project).length);
      signal.addEventListener("abort", () => { pending.delete(read); reject(new DOMException("aborted", "AbortError")); }, { once: true });
      if (server.hold(read)) return;
      pending.delete(read);
      resolve(server.refuse(read) ? Response.json({ error: "unavailable" }, { status: 503 }) : rolePanelAnswer(server.view, String(input), server.page));
    });
  }) as unknown as typeof fetch;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const settle = () => act(async () => { await new Promise(resolve => original.setTimeout(resolve, 15)); });
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
  try {
    await check({ reads, open: () => [...pending], profileReads: () => profileReads, posts, busiest: () => busiest, server, settle, $,
      poll: async () => { await act(async () => { for (const timer of [...intervals.values()]) if (timer.delay === 15_000) timer.run(); }); await settle(); },
      expire: async () => { await act(async () => { for (const [id, run] of [...limits]) { limits.delete(id); run(); } }); await settle(); },
      scroll: async () => { await act(async () => { for (const run of [...waiting]) run(); }); await settle(); },
      show: async (element) => { await act(async () => { root.render(element); }); await settle(); },
      press: async (selector) => { const target = $(selector); if (!target) throw new Error(`nothing at ${selector}`); await act(async () => { target.click(); }); await settle(); },
      toggle: async (selector) => { await act(async () => { const list = $(selector) as HTMLDetailsElement; list.open = true; list.dispatchEvent(new dom.Event("toggle") as unknown as Event); }); await settle(); },
      text: (selector) => $(selector)?.textContent ?? "", ids: (attr = "data-learned-rule") => [...document.querySelectorAll(`[data-level-pane] [${attr}]`)].map(row => row.getAttribute(attr)!) });
  } finally {
    await act(async () => { root.unmount(); }); await settle(); host.remove(); waiting.clear();
    Object.assign(globalThis, original);
  }
}
const open = (project: string, focusRule?: string, names?: Record<string, string>) => <RulesWindow project={project} focusRule={focusRule} projectNames={names} onClose={() => {}} />;
const overviews = (screen: Screen) => screen.reads.filter(read => read.panel === "overview");
const levelRow = (scope: string) => `[data-profile-level="${scope}"]`;

test("a rules read slower than a poll interval still draws the selected level", () => withServer(rules("slow-poll"), async (screen) => {
  screen.server.hold = () => true;
  await screen.show(open("slow-poll", "r_kept"));
  expect(screen.$("[data-rules-window-loading]")).not.toBeNull();
  await screen.poll();
  expect(screen.reads).toHaveLength(1);
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.$("[data-rules-window-loading]")).toBeNull();
  expect(screen.text("[data-level-pane]")).toContain("Retain the first completed rules reading.");
  await screen.poll();
  expect(overviews(screen).length).toBeGreaterThan(1);
  expect(screen.busiest()).toBe(1);
}));

test("a stalled read of the levels says so beside Retry, and the next poll or the press recovers", () => withServer(rules("stalled"), async (screen) => {
  screen.server.hold = () => true;
  await screen.show(open("stalled"));
  await screen.expire();
  expect(screen.reads[0]!.signal.aborted).toBe(true);
  expect(screen.text("[role=alert]")).toBe(en("roleMemory.failed.levels") + en("memoryProfile.retry"));
  await screen.poll(); expect(overviews(screen)).toHaveLength(2);
  await screen.expire();
  screen.server.hold = () => false;
  await screen.press("[data-rules-retry]");
  expect(screen.$("[role=alert]")).toBeNull();
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
}));

test("switching projects ends the old read and reads the new project at once, under its display name", () => withServer(rules("next-project"), async (screen) => {
  screen.server.hold = () => true;
  const names = { "next-project": "Orchard" };
  await screen.show(open("previous-project", undefined, names));
  await screen.show(open("next-project", undefined, names));
  expect(screen.reads.map(read => read.project)).toEqual(["previous-project", "next-project"]);
  expect(screen.reads[0]!.signal.aborted).toBe(true);
  expect(screen.text("#rules-window-title")).toBe(en("memoryProfile.title", { project: "Orchard" }));
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.$("[data-level-pane]")).not.toBeNull();
}));

test("a saved profile opens before the first rules answer with its levels and topics held, and without paid generation", () => withServer(rules("cold-profile"), async (screen) => {
  screen.server.topic = ["r_kept"];
  screen.server.hold = () => true;
  await screen.show(open("cold-profile"));
  expect(screen.profileReads()).toBe(1);
  expect(document.body.textContent).toContain("Saved project overview");
  expect(screen.$("[data-profile-summarize]")).toBeNull();
  const topic = screen.$("[data-profile-topic]") as HTMLButtonElement;
  expect(topic.disabled).toBe(true);
  expect((screen.$("[data-profile-level]") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.$("[data-level-pane]")).toBeNull();
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.$("[data-profile-summarize]")).not.toBeNull();
  await screen.press("[data-profile-topic]");
  expect(screen.text('[data-level-pane="topic"]')).toContain("Retain the first completed rules reading.");
  expect(screen.posts).toHaveLength(0);
}));

test("opened again, the window draws its last reading at once and refreshes behind it", () => withServer(rules("again"), async (screen) => {
  await screen.show(open("again"));
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  await screen.show(null);
  const scope = screen.server.view.scopes[0]!;
  screen.server.view = { ...screen.server.view, scopes: [{ ...scope, revision: 2, active: [...scope.active, rule("b3")] }, ...screen.server.view.scopes.slice(1)] };
  screen.server.hold = () => true;
  const before = screen.reads.length;
  await screen.show(open("again"));
  expect(screen.$("[data-rules-window-loading]")).toBeNull();
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  expect(screen.reads.length).toBe(before + 1);
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.ids()).toEqual(["b3", "b2", "b1", "b0"]);
}));

test("the menu row and the window it opens share one read", () => withServer(rules("shared"), async (screen) => {
  screen.server.hold = () => true;
  await screen.show(<><LearnedRulesRow project="shared" size="menu" /><LearnedRulesWindowHost /></>);
  expect(screen.reads).toHaveLength(1);
  await screen.press("[data-learned-rules-open]");
  /* The menu closes as the window opens. */
  await screen.show(<>{null}<LearnedRulesWindowHost /></>);
  expect(screen.$("[data-rules-window]")).not.toBeNull();
  expect(screen.reads).toHaveLength(1);
  expect(screen.reads[0]!.signal.aborted).toBe(false);
  screen.server.hold = () => false;
  await screen.open()[0]!.answer(); await screen.settle();
  expect(overviews(screen)).toHaveLength(1);
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  await screen.show(<LearnedRulesRow project="shared" size="menu" />);
  expect(screen.text("[data-learned-rules-count]")).toBe(en("roleMemory.total", { count: 4 }));
}));

/* Every way to read or change a rule, over lists longer than a page. */
test("no press ever asks for the whole project view, and every page of every list is reachable, one read at a time", () => {
  const view = rules("bounded");
  view.scopes[0] = level("role:bounded:builder", "role", many("b", 70), many("gone", 40, { state: "archived", reason: "deleted" }));
  view.scopes[1]!.active = [rule("r_kept", { versions: Array.from({ length: 35 }, (_, index) => ({ id: `v${index}`, rule: `Earlier wording ${index}.`, why: "w", hints: [], createdAt: AT })) })];
  view.curation!.passes = Array.from({ length: 40 }, (_, index) => pass(`pass${index}`));
  return withServer(view, async (screen) => {
    await screen.show(open("bounded"));
    expect(screen.ids()).toEqual(many("b", 70).map(held => held.id).reverse());
    await screen.press("[data-rules-history]");
    expect(screen.ids("data-left-rule")).toHaveLength(32);
    await screen.scroll();
    expect(screen.ids("data-left-rule")).toHaveLength(40);
    await screen.toggle("[data-curation-history]");
    await screen.scroll();
    expect(document.querySelectorAll("[data-curation-pass]")).toHaveLength(40);
    await screen.press('[data-curation-undo="pass39"]');
    expect(screen.$('[data-curation-undo="pass39"]')!.textContent).toBe(en("roleMemory.pass.undone"));
    await screen.press('[data-left-rule-restore="gone39"]');
    expect(screen.ids()[0]).toBe("gone39");
    await screen.press('[data-learned-rule-delete="b5"]');
    expect(screen.ids()).not.toContain("b5");
    await screen.press("[data-rules-undo-button]");
    expect(screen.ids()).toContain("b5");
    await screen.press(levelRow("project:bounded"));
    await screen.press('[data-learned-rule="r_kept"] button');
    await screen.toggle("[data-rule-versions]");
    expect(document.querySelectorAll("[data-rule-revert]")).toHaveLength(32);
    await screen.scroll();
    expect(document.querySelectorAll("[data-rule-revert]")).toHaveLength(35);
    await screen.press('[data-rule-revert="v0"]');
    expect(screen.text('[data-learned-rule="r_kept"]')).toContain("Earlier wording 0.");
    expect(screen.posts.map(held => held.action)).toEqual(["revert-pass", "restore", "delete", "restore", "revert"]);
    await screen.poll();
    expect(screen.reads.every(read => read.panel !== null)).toBe(true);
    expect(new Set(screen.reads.map(read => read.panel))).toEqual(new Set(["overview", "active", "left", "versions", "passes", "schedule"]));
    expect(screen.busiest()).toBe(1);
    expect(screen.$("[role=alert]")).toBeNull();
  });
});

test("a level that cannot be read names itself beside Retry, while the levels that were read stay", () => withServer(rules("one-fails"), async (screen) => {
  screen.server.refuse = read => read.target === "project:one-fails";
  await screen.show(open("one-fails"));
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  await screen.press(levelRow("project:one-fails"));
  expect(screen.text("[data-level-pane] [role=alert]")).toBe(en("roleMemory.failed.level") + en("memoryProfile.retry"));
  expect(document.querySelectorAll("[data-profile-level]")).toHaveLength(3);
  await screen.press(levelRow("role:one-fails:builder"));
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  expect(screen.$("[data-level-pane] [role=alert]")).toBeNull();
  await screen.press(levelRow("project:one-fails"));
  screen.server.refuse = () => false;
  await screen.press("[data-rules-retry]");
  expect(screen.$("[role=alert]")).toBeNull();
  expect(screen.ids()).toEqual(["r_kept"]);
  /* A refresh that fails keeps what was on screen. */
  const scope = screen.server.view.scopes[1]!;
  screen.server.view = { ...screen.server.view, scopes: [screen.server.view.scopes[0]!, { ...scope, revision: 9 }, screen.server.view.scopes[2]!] };
  screen.server.refuse = read => read.panel === "active";
  await screen.poll();
  expect(screen.ids()).toEqual(["r_kept"]);
  expect(screen.$("[data-level-pane] [data-rules-retry]")).not.toBeNull();
  screen.server.refuse = read => read.panel === "overview";
  await screen.poll();
  expect(document.querySelectorAll("[data-profile-level]")).toHaveLength(3);
  expect(document.body.textContent).toContain(en("roleMemory.failed.levels"));
}));

test("a removed-rules list, a topic and a link that cannot be read name themselves", () => {
  const view = rules("others-fail");
  view.scopes[0]!.left = [rule("gone", { state: "archived", reason: "deleted" })];
  return withServer(view, async (screen) => {
    screen.server.topic = ["r_kept"];
    screen.server.refuse = read => read.panel === "left" || read.panel === "rule" || read.panel === "schedule";
    await screen.show(open("others-fail", "r_kept"));
    expect(document.body.textContent).toContain(en("roleMemory.failed.linked"));
    /* Said in view, whether the curator's list is open or not. */
    expect([...document.querySelectorAll("[data-rules-read-failed]")].filter(line => !line.closest("details")).map(line => line.firstElementChild!.textContent)).toContain(en("roleMemory.failed.schedule"));
    expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
    await screen.press("[data-rules-history]");
    expect(screen.text("[data-level-pane] [role=alert]")).toContain(en("roleMemory.failed.left"));
    await screen.press("[data-profile-topic]");
    expect(screen.text('[data-level-pane="topic"] [role=alert]')).toContain(en("roleMemory.failed.topic"));
  });
});

test("a rule that changes between two pages is followed without an error or a gap", () => {
  const view = rules("moving");
  view.scopes[0] = level("role:moving:builder", "role", many("b", 70));
  return withServer(view, async (screen) => {
    let changes = 0;
    screen.server.hold = read => read.panel === "active" && read.cursor !== "" && changes < 2;
    await screen.show(open("moving"));
    for (const added of ["late", "later"]) {
      /* The first page is on screen when the level gains a rule, and its cursor is refused. */
      expect(screen.ids().length).toBeGreaterThanOrEqual(32);
      const scope = screen.server.view.scopes[0]!;
      screen.server.view = { ...screen.server.view, scopes: [{ ...scope, revision: scope.revision + 1, active: [...scope.active, rule(added)] }, ...screen.server.view.scopes.slice(1)] };
      changes++;
      await screen.open()[0]!.answer(); await screen.settle();
      expect(screen.$("[role=alert]")).toBeNull();
    }
    expect(screen.ids()).toEqual(["later", "late", ...many("b", 70).map(held => held.id).reverse()]);
    expect(screen.busiest()).toBe(1);
  });
});

test("the time of the next curator pass gives way to a level the reader opens", () => withServer(rules("yielding"), async (screen) => {
  screen.server.hold = read => read.panel === "schedule";
  await screen.show(open("yielding"));
  expect(screen.text("[data-curation-history] summary")).toContain(en("roleMemory.nextRun", { at: "…" }));
  const schedule = screen.open()[0]!;
  expect(schedule.panel).toBe("schedule");
  await screen.press(levelRow("project:yielding"));
  expect(schedule.signal.aborted).toBe(true);
  expect(screen.ids()).toEqual(["r_kept"]);
  await screen.open()[0]!.answer(); await screen.settle();
  expect(screen.$("[role=alert]")).toBeNull();
}));

for (const fault of ["answers 503", "hangs"] as const) test(`a next-pass read that ${fault} leaves the rules drawn and only its own line missing`, () => withServer(rules(`schedule-${fault}`), async (screen) => {
  screen.server.hold = read => fault === "hangs" && read.panel === "schedule";
  screen.server.refuse = read => read.panel === "schedule";
  const said = () => [...document.querySelectorAll("[data-rules-read-failed]")].map(line => line.firstElementChild!.textContent);
  await screen.show(open(`schedule-${fault}`));
  expect(screen.ids()).toEqual(["b2", "b1", "b0"]);
  expect(screen.text("[data-curation-history] summary")).toContain(en("roleMemory.nextRun", { at: "…" }));
  /* The rules stay usable while it hangs. */
  await screen.press(levelRow(`project:schedule-${fault}`));
  expect(screen.ids()).toEqual(["r_kept"]);
  if (fault === "hangs") {
    expect(said()).toEqual([]);
    await screen.expire();
  }
  expect(said()).toEqual([en("roleMemory.failed.schedule")]);
  expect(screen.ids()).toEqual(["r_kept"]);
  /* The next poll asks again, and the line appears. */
  screen.server.hold = () => false; screen.server.refuse = () => false;
  await screen.poll();
  expect(said()).toEqual([]);
  expect(screen.text("[data-curation-history] summary")).not.toContain("…");
}));
