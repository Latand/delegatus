import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { Window } from "happy-dom";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { HistoryPage, LocalProfile, ProfileAction, ProfilePanel, RuleListPage } from "@/lib/memory/localProfile/contract";
import type { RoleMemoryProjectView, RuleView } from "@/lib/memory/roleTypes";

/* The memory profile kept on this machine, pressed through the real window
   over a server that keeps what it was told (docs/design/memory-profiles.md §10). */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, SVGElement: dom.SVGElement, Node: dom.Node, NodeFilter: dom.NodeFilter, CustomEvent: dom.CustomEvent });
dom.HTMLElement.prototype.scrollIntoView = () => {};
installActEnv();
/* React decides how a field reports its changes when it loads, so it loads into the DOM above. */
const { createRoot } = await import("react-dom/client");
const { RulesWindow } = await import("./LearnedRules");
afterAll(() => dom.happyDOM.close());
beforeEach(() => setLocale("en"));

const en = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const rule = (id: string): RuleView => ({ id, rule: `Rule ${id}.`, why: `Why ${id}.`, state: "active", hints: [], roleId: null, fixRound: false, stageId: "build", fresh: false, createdAt: "2026-01-01T00:00:00.000Z", changedAt: "2026-01-01T00:00:00.000Z" });
const rules: RoleMemoryProjectView = { project: "garden", enabled: true, scopes: [{ scope: "project:garden", kind: "project", roleId: null, revision: 1, chars: 40, bound: 12000, addedToday: 0, left: [], active: [rule("r_one"), rule("r_two")] }] };
const HEAD = "a".repeat(40), FIRST = "b".repeat(40);
const kept = (change: Partial<LocalProfile> = {}): LocalProfile => ({
  profileId: "sample-profile", name: "My memory", language: "en", visibility: "private", storage: { kind: "local" }, base: HEAD,
  commitCount: 2, ruleCount: 2, heldBackCount: 0, excluded: [], heldBack: [], lastSync: { at: "2026-01-01T10:00:00.000Z", outcome: "synced" }, dirty: false, ...change,
});
const local = (change: Partial<LocalProfile> = {}): ProfilePanel => ({ state: "local", pausedBy: null, profile: kept(change) });
const NONE: ProfilePanel = { state: "none", pausedBy: null, profile: null };

type Answer = { status: number; body: unknown } | ProfilePanel;
interface Server {
  panel: Answer | (() => Promise<Response>);
  act?: (action: ProfileAction, server: Server) => Answer | Promise<Answer>;
  history?: (cursor: string | null) => HistoryPage | null;
  list?: (kind: string) => RuleListPage | Promise<Response>;
  exported?: () => Response;
}
const respond = (answer: Answer) => "status" in answer ? Response.json(answer.body, { status: answer.status }) : Response.json(answer);

interface Screen {
  server: Server; posts: ProfileAction[]; reads: () => number; closed: () => number;
  $: (selector: string) => HTMLElement | null; press: (selector: string) => Promise<void>; settle: (ms?: number) => Promise<void>; poll: () => Promise<void>;
  type: (selector: string, value: string) => Promise<void>; text: () => string; page: () => string | undefined; focused: () => HTMLElement | null;
}

async function withWindow(server: Server, check: (screen: Screen) => Promise<void>) {
  const original = { fetch: globalThis.fetch, interval: globalThis.setInterval, clear: globalThis.clearInterval };
  const timers = new Map<unknown, () => void>();
  globalThis.setInterval = ((run: () => void) => { const id = {}; timers.set(id, run); return id; }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => { timers.delete(id); }) as typeof clearInterval;
  const posts: ProfileAction[] = [];
  let reads = 0, closed = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/role-memory") return Response.json(rules);
    if (url.pathname === "/api/memory-profile/export") return server.exported!();
    if (url.pathname === "/api/memory-profile/history") { const page = server.history!(url.searchParams.get("cursor")); return page ? Response.json(page) : Response.json({ code: "git_deadline" }, { status: 503 }); }
    if (url.pathname === "/api/memory-profile/rules" && (init?.method ?? "GET") === "GET") {
      const page = await server.list!(url.searchParams.get("kind")!);
      return page instanceof Response ? page : Response.json(page);
    }
    if (url.pathname === "/api/memory-profile") {
      if (init?.method !== "POST") { reads++; return typeof server.panel === "function" ? server.panel() : respond(server.panel); }
      const action = JSON.parse(String(init.body)) as ProfileAction;
      posts.push(action);
      const answer = await server.act!(action, server);
      if (!("status" in answer)) server.panel = answer;
      return respond(answer);
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
  try {
    await act(async () => { root.render(<RulesWindow project="garden" projectNames={{ "repo-b": "Orchard" }} onClose={() => { closed++; }} />); });
    await settle(5);
    await check({ server, posts, reads: () => reads, closed: () => closed, $, settle,
      press: async (selector) => { const target = $(selector); if (!target) throw new Error(`nothing at ${selector}`); await act(async () => { target.click(); }); await settle(5); },
      poll: async () => { await act(async () => { for (const run of [...timers.values()]) run(); }); await settle(5); },
      type: async (selector, value) => { await act(async () => {
        const field = $(selector) as HTMLInputElement;
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      }); },
      text: () => $("[data-profile-page]")?.textContent ?? "", page: () => $("[data-profile-page]")?.dataset.profilePage, focused: () => document.activeElement as HTMLElement | null });
  } finally {
    await act(async () => { root.unmount(); }); host.remove();
    Object.assign(globalThis, { fetch: original.fetch, setInterval: original.interval, clearInterval: original.clear });
  }
}
const OPEN = '[data-profile-go="panel"]';

test("a profile is created on this machine under the name that was typed, and its page says where it is kept", () => withWindow({
  panel: NONE, act: (action) => action.action === "create" ? local({ name: action.name, commitCount: 1, base: FIRST }) : NONE,
}, async ({ $, press, type, posts, page, text }) => {
  expect($("[data-profile-entry]")!.textContent).toContain(en("profilePage.entry.none"));
  await press(OPEN);
  expect(page()).toBe("none");
  /* Joining and importing are named here and cannot be pressed yet. */
  for (const later of ["join", "import"]) {
    expect($(`[data-profile-later="${later}"]`)!.textContent).toContain(en("profilePage.later"));
    expect($(`[data-profile-later="${later}"] button`)).toBeNull();
  }
  await press("[data-profile-primary]");
  expect(page()).toBe("create");
  expect(($('[data-profile-storage="local"] input') as HTMLInputElement).checked).toBe(true);
  expect(($('[data-profile-storage="later"] input') as HTMLInputElement).disabled).toBe(true);
  await type("[data-profile-name]", "   ");
  expect(($("[data-profile-primary]") as HTMLButtonElement).disabled).toBe(true);
  await type("[data-profile-name]", "  Garden notes ");
  await press("[data-profile-primary]");
  expect(posts).toEqual([{ action: "create", name: "Garden notes", language: "en" }]);
  expect(page()).toBe("local");
  expect(text()).toContain("Garden notes");
  expect($("[data-profile-state]")!.textContent).toBe(en("profilePage.local"));
}));

test("the first commit shows as being written while the server works, and a lost one offers the same write again", () => {
  let finish!: (answer: Answer) => void;
  return withWindow({ panel: NONE, act: (action) => action.action === "create" ? new Promise<Answer>((resolve) => { finish = resolve; }) : local() }, async ({ $, press, server, posts, page, settle, text }) => {
    await press(OPEN); await press("[data-profile-primary]"); await press("[data-profile-primary]");
    expect(page()).toBe("creating");
    expect($("[role=progressbar]")).not.toBeNull();
    server.panel = { state: "retryable", pausedBy: null, profile: kept({ base: null, commitCount: 0, ruleCount: null, heldBackCount: null, lastSync: { at: "2026-01-01T10:00:00.000Z", outcome: "failed", detail: "git_deadline" }, dirty: true }) };
    finish({ status: 503, body: { code: "git_deadline" } });
    await settle(5);
    expect(page()).toBe("retryable");
    expect(text()).toContain(en("profilePage.error.deadline"));
    await press("[data-profile-primary]");
    expect(posts.at(-1)).toEqual({ action: "record" });
    expect(page()).toBe("local");
  });
});

test("changes are recorded once there are some, and a failed recording says what stayed", () => withWindow({
  panel: local(), act: (_action, server) => { server.panel = local({ dirty: true, lastSync: { at: "2026-01-01T11:00:00.000Z", outcome: "failed", detail: "git_write_failed" } }); return { status: 503, body: { code: "git_write_failed" } }; },
}, async ({ $, press, poll, server, posts, page, text }) => {
  await press(OPEN);
  expect(($('[data-profile-primary="record"]') as HTMLButtonElement).disabled).toBe(true);
  server.panel = local({ dirty: true });
  await poll();
  expect(($('[data-profile-primary="record"]') as HTMLButtonElement).disabled).toBe(false);
  await press('[data-profile-primary="record"]');
  expect(page()).toBe("unrecorded");
  expect(text()).toContain(en("profilePage.error.git"));
  expect(text()).toContain(en("profilePage.unchanged"));
  server.act = () => local({ commitCount: 3 });
  await press('[data-profile-primary="retry"]');
  expect(posts).toEqual([{ action: "record" }, { action: "record" }]);
  expect(page()).toBe("local");
}));

test("a conflict with another window is said once and the newer panel takes over", () => withWindow({
  panel: local({ dirty: true }), act: (_action, server) => { server.panel = local({ dirty: true, commitCount: 7 }); return { status: 409, body: { code: "profile_changed" } }; },
}, async ({ $, press, text }) => {
  await press(OPEN); await press('[data-profile-primary="record"]');
  expect($("[data-profile-foot] [role=alert]")!.textContent).toBe(en("profilePage.refused"));
  expect($('[data-profile-go="history"]')!.textContent).toContain("7");
  await press('[data-profile-go="storage"]');
  expect(text()).not.toContain(en("profilePage.refused"));
}));

test("a press's answer is never overwritten by a read that was already out", () => {
  let slow!: (answer: Response) => void;
  return withWindow({ panel: local({ dirty: true }), act: () => local({ commitCount: 3 }) }, async ({ $, press, poll, server, settle }) => {
    await press(OPEN);
    server.panel = () => new Promise<Response>((resolve) => { slow = resolve; });
    await poll();
    await press('[data-profile-primary="record"]');
    slow(Response.json(local({ dirty: true, commitCount: 2 })));
    await settle(5);
    expect($('[data-profile-go="history"]')!.textContent).toContain("3");
    expect(($('[data-profile-primary="record"]') as HTMLButtonElement).disabled).toBe(true);
  });
});

test("a reader who does not own the installation is told who does, with nothing to press", () => withWindow({ panel: { status: 403, body: { code: "owner_required" } } }, async ({ $, press, page, text }) => {
  expect($("[data-profile-entry]")!.textContent).toContain(en("profilePage.entry.owner"));
  await press(OPEN);
  expect(page()).toBe("owner");
  expect(text()).toContain(en("profilePage.owner"));
  expect($("[data-profile-primary]")).toBeNull();
}));

test("a profile that cannot be read says so and reads again on request; a later failed poll keeps what was read", () => withWindow({ panel: { status: 503, body: { code: "profile_unavailable" } } }, async ({ $, press, poll, server, page }) => {
  await press(OPEN);
  expect(page()).toBe("failed");
  server.panel = local();
  await press("[data-profile-primary]");
  expect(page()).toBe("local");
  server.panel = { status: 503, body: { code: "profile_unavailable" } };
  await poll();
  expect(page()).toBe("local");
  await press("[data-profile-back]");
  expect($("[data-profile-entry]")!.textContent).toContain("My memory");
}));

test("rules paused by the memory setting lead to that setting, and new changes can still be recorded", () => withWindow({
  panel: { ...local({ dirty: true }), pausedBy: "memorySource" } as ProfilePanel, act: () => ({ ...local({ commitCount: 3 }), pausedBy: "memorySource" }) as ProfilePanel,
}, async ({ $, press, posts, page, closed }) => {
  const asked: unknown[] = [];
  dom.addEventListener("delegatus:open-settings-window", (event) => { asked.push((event as unknown as CustomEvent).detail); });
  await press(OPEN);
  expect(page()).toBe("memorySource");
  await press('[data-profile-secondary="record"]');
  expect(posts).toEqual([{ action: "record" }]);
  expect($("[data-profile-secondary]")).toBeNull();
  await press('[data-profile-primary="settings"]');
  expect(closed()).toBe(1);
  expect(asked).toMatchObject([{ section: "memory" }]);
}));

test("the kill switch is named with the variable that set it", () => withWindow({ panel: { ...local(), pausedBy: "killSwitch" } as ProfilePanel }, async ({ $, press, text }) => {
  await press(OPEN);
  expect($("[data-profile-state]")!.textContent).toBe(en("profilePage.paused.switch"));
  await press("[data-settings-details-toggle]");
  expect(text()).toContain("LLV_ROLE_MEMORY=off");
}));

test("the history reads page by page, and a commit opens with its counts and a restore that waits", () => {
  const commit = (id: string, change: Partial<HistoryPage["commits"][number]> = {}) => ({ commit: id, at: "2026-01-01T10:00:00.000Z", machine: "studio", added: 0, changed: 0, removed: 0, ...change });
  const asked: (string | null)[] = [];
  let broken = false;
  return withWindow({ panel: local(), history: (cursor) => { asked.push(cursor); if (broken) return null; return cursor ? { commits: [commit(FIRST, { added: 4 })], nextCursor: null } : { commits: [commit(HEAD, { added: 1, removed: 2 }), commit("c".repeat(40))], nextCursor: FIRST }; } }, async ({ $, press, page, text, focused }) => {
    await press(OPEN); await press('[data-profile-go="history"]');
    expect(page()).toBe("history");
    const row = (id: string) => $(`[data-profile-go="commit:${id}"]`);
    expect(row(HEAD)!.textContent).toContain(`${en("profilePage.added", { n: 1 })} · ${en("profilePage.removed", { n: 2 })}`);
    expect(row("c".repeat(40))!.textContent).toContain(en("profilePage.commit.noRules"));
    /* Nothing is called the first commit until the whole history has been read. */
    expect(text()).not.toContain(en("profilePage.commit.created"));
    broken = true;
    await press("[data-profile-more]");
    expect(text()).toContain(en("profilePage.list.failed"));
    expect(row(HEAD)).not.toBeNull();
    broken = false;
    await press("[data-profile-reload]"); await press("[data-profile-more]");
    expect(asked).toEqual([null, FIRST, null, FIRST]);
    expect(row(FIRST)!.textContent).toContain(en("profilePage.commit.created"));
    expect($("[data-profile-more]")).toBeNull();
    await press(`[data-profile-go="commit:${FIRST}"]`);
    expect(page()).toBe("commit");
    expect(($('[data-profile-primary="restore"]') as HTMLButtonElement).disabled).toBe(true);
    await press("[data-profile-back]");
    expect(focused()!.dataset.profileGo).toBe(`commit:${FIRST}`);
    /* The commit the profile stands on has nothing to be restored to. */
    await press(`[data-profile-go="commit:${HEAD}"]`);
    expect($("[data-profile-primary]")).toBeNull();
    await press("[data-profile-back]"); await press("[data-profile-back]");
    expect(focused()!.dataset.profileGo).toBe("history");
    await press("[data-profile-back]");
    expect($("[data-profile-page]")).toBeNull();
    expect(focused()!.dataset.profileGo).toBe("panel");
  });
});

test("a commit opened from a later history page stays readable when another window records a change", () => {
  const NEW = "d".repeat(40);
  const commit = (id: string, change: Partial<HistoryPage["commits"][number]> = {}) => ({ commit: id, at: "2026-01-01T10:00:00.000Z", machine: "studio", added: 0, changed: 0, removed: 0, ...change });
  const asked: (string | null)[] = [];
  let head = HEAD;
  return withWindow({ panel: local(), history: (cursor) => {
    asked.push(cursor);
    if (cursor === FIRST) return { commits: [commit(FIRST, { added: 4 })], nextCursor: null };
    return head === NEW ? { commits: [commit(NEW, { changed: 1 })], nextCursor: HEAD } : { commits: [commit(HEAD, { added: 1 })], nextCursor: FIRST };
  } }, async ({ $, press, poll, server, page, text }) => {
    await press(OPEN); await press('[data-profile-go="history"]'); await press("[data-profile-more]");
    await press(`[data-profile-go="commit:${FIRST}"]`);
    const opened = text();
    expect(opened).toContain(en("profilePage.commit.createdOn", { machine: "studio" }));
    head = NEW;
    server.panel = local({ base: NEW, commitCount: 3 });
    await poll();
    /* The history was read again from its first page, which no longer holds the open commit. */
    expect(asked).toEqual([null, FIRST, null]);
    expect(page()).toBe("commit");
    expect(text()).toBe(opened);
    expect(($('[data-profile-primary="restore"]') as HTMLButtonElement).disabled).toBe(true);
    await press("[data-profile-back]");
    expect($(`[data-profile-go="commit:${NEW}"]`)).not.toBeNull();
  });
});

test("a rule is left out of the profile after one question, and comes back from the rules or from the list", () => withWindow({
  panel: local(),
  act: (action, server) => {
    if (action.action !== "exclude") throw new Error("unexpected action");
    const before = (server.panel as ProfilePanel).profile!.excluded;
    return local({ dirty: true, excluded: action.excluded ? [...before, action.id] : before.filter((id) => id !== action.id) });
  },
  list: () => ({ items: [{ id: "r_one", reason: "excluded", rule: "Rule r_one.", why: "Why r_one.", scope: "project:repo-b" }], nextCursor: null }),
}, async ({ $, press, posts, text, focused }) => {
  const toggle = '[data-rule-sync-toggle="r_one"]';
  await press('[data-learned-rule="r_one"] button[aria-expanded]');
  await press(toggle);
  expect($("[data-rules-window]")!.hasAttribute("inert")).toBe(true);
  await press("[data-profile-keep]");
  expect(posts).toEqual([]);
  expect($("[data-rules-window]")!.hasAttribute("inert")).toBe(false);
  await press(toggle); await press("[data-profile-confirm]");
  expect(posts).toEqual([{ action: "exclude", id: "r_one", excluded: true }]);
  expect($("[data-profile-question]")).toBeNull();
  expect($('[data-learned-rule="r_one"]')!.textContent).toContain(en("profilePage.excluded.mark"));
  await press(toggle);
  expect(posts.at(-1)).toEqual({ action: "exclude", id: "r_one", excluded: false });
  expect($('[data-learned-rule="r_one"] [data-rule-sync="on"]')).not.toBeNull();

  await press(toggle); await press("[data-profile-confirm]");
  await press(OPEN);
  expect($('[data-profile-go="excluded"]')!.textContent).toContain("1");
  await press('[data-profile-go="excluded"]');
  /* The rule is named with its project's own name. */
  expect(text()).toContain("Orchard");
  await press('[data-profile-sync-again="r_one"]');
  expect(posts.at(-1)).toEqual({ action: "exclude", id: "r_one", excluded: false });
  expect(text()).toContain(en("profilePage.excluded.back"));
  /* Its row on the panel left with the last rule, so the keyboard lands on the way back. */
  await press("[data-profile-back]");
  expect($('[data-profile-go="excluded"]')).toBeNull();
  expect(focused()!.hasAttribute("data-profile-back")).toBe(true);
}));

test("a refused exclusion keeps the question open and the rule in the profile", () => withWindow({ panel: local(), act: () => ({ status: 409, body: { code: "profile_changed" } }) }, async ({ $, press }) => {
  await press('[data-learned-rule="r_two"] button[aria-expanded]');
  await press('[data-rule-sync-toggle="r_two"]'); await press("[data-profile-confirm]");
  expect($("[data-profile-question] [role=alert]")!.textContent).toBe(en("profilePage.refused"));
  await press("[data-profile-keep]");
  expect($("[data-rules-sync-refused]")).toBeNull();
  expect($('[data-rule-sync="off"]')).toBeNull();
}));

test("held-back rules go in only once ticked, with the text that was read, and are recorded", () => {
  const held = [{ id: "r_one", reason: "privacy_hint" as const }, { id: "r_two", reason: "privacy_hint" as const }, { id: "r_odd", reason: "unsupported_scope" as const }];
  return withWindow({
    panel: local({ heldBack: held, heldBackCount: 3 }),
    act: (action) => action.action === "acknowledge" ? local({ dirty: true, heldBack: held, heldBackCount: 3 }) : local({ commitCount: 3, heldBack: held.slice(1), heldBackCount: 2 }),
    list: () => ({ items: held.map(({ id, reason }) => ({ id, reason, rule: `Rule ${id}.`, why: `Why ${id}.`, scope: "machine", ...(reason === "privacy_hint" ? { review: `seen-${id}`, acknowledged: false } : {}) })) as RuleListPage["items"], nextCursor: null }),
  }, async ({ $, press, posts, page }) => {
    await press(OPEN);
    expect($('[data-settings-dot="warn"]')).not.toBeNull();
    await press('[data-profile-go="held"]');
    expect(($("[data-profile-primary]") as HTMLButtonElement).disabled).toBe(true);
    expect($('[data-profile-tick="r_odd"]')).toBeNull();
    await press('[data-profile-tick="r_one"]');
    await press("[data-profile-primary]");
    expect(posts).toEqual([{ action: "acknowledge", id: "r_one", review: "seen-r_one" }, { action: "record" }]);
    expect(page()).toBe("local");
    expect($('[data-profile-go="held"]')!.textContent).toContain("2");
  });
});

test("a held-back rule that was also stopped offers no tick, says why, and can be synced again from there", () => {
  const held = [{ id: "r_one", reason: "privacy_hint" as const }, { id: "r_two", reason: "privacy_hint" as const }];
  const panel = (excluded: string[], change: Partial<LocalProfile> = {}) => local({ heldBack: held, heldBackCount: 2, excluded, ...change });
  return withWindow({
    panel: panel(["r_one", "r_two"]),
    act: (action, server) => {
      const before = (server.panel as ProfilePanel).profile!.excluded;
      if (action.action === "exclude") return panel(before.filter((id) => id !== action.id), { dirty: true });
      return action.action === "acknowledge" ? panel(before, { dirty: true }) : panel(before, { commitCount: 3, heldBack: held.slice(0, 1), heldBackCount: 1 });
    },
    list: () => ({ items: held.map(({ id, reason }) => ({ id, reason, rule: `Rule ${id}.`, why: `Why ${id}.`, scope: "machine", review: `seen-${id}`, acknowledged: false })), nextCursor: null }),
  }, async ({ $, press, posts, page, text }) => {
    await press(OPEN);
    /* A rule that stays out whatever is read leaves nothing waiting to be read. */
    expect($('[data-settings-dot="warn"]')).toBeNull();
    await press('[data-profile-go="held"]');
    expect($("[data-profile-tick]")).toBeNull();
    expect($("[data-profile-primary]")).toBeNull();
    expect($('[data-profile-stopped="r_one"]')!.textContent).toBe(en("profilePage.held.stopped"));
    expect(text()).toContain("Rule r_two.");
    await press('[data-profile-sync-again="r_two"]');
    expect(posts).toEqual([{ action: "exclude", id: "r_two", excluded: false }]);
    expect($('[data-profile-tick="r_one"]')).toBeNull();
    expect($('[data-profile-stopped="r_two"]')).toBeNull();
    await press('[data-profile-tick="r_two"]');
    await press("[data-profile-primary]");
    expect(posts.slice(1)).toEqual([{ action: "acknowledge", id: "r_two", review: "seen-r_two" }, { action: "record" }]);
    expect(page()).toBe("local");
  });
});

test("a held-back rule that changed since it was read is read again and nothing is recorded", () => {
  let reads = 0;
  return withWindow({
    panel: local({ heldBack: [{ id: "r_one", reason: "privacy_hint" }], heldBackCount: 1 }),
    act: () => ({ status: 409, body: { code: "review_changed" } }),
    list: () => { reads++; return { items: [{ id: "r_one", reason: "privacy_hint", rule: `Text ${reads}.`, why: "Why.", scope: "machine", review: `seen-${reads}`, acknowledged: false }] as RuleListPage["items"], nextCursor: null }; },
  }, async ({ $, press, posts, text }) => {
    await press(OPEN); await press('[data-profile-go="held"]'); await press('[data-profile-tick="r_one"]'); await press("[data-profile-primary]");
    expect(posts).toHaveLength(1);
    expect(text()).toContain("Text 2.");
    expect($("[data-profile-foot] [role=alert]")!.textContent).toBe(en("profilePage.held.changed"));
    expect(($('[data-profile-tick="r_one"]') as HTMLInputElement).checked).toBe(false);
  });
});

test("a tick holds the text that was read: a rule whose text changed while it was ticked needs a fresh tick before anything is sent", () => {
  let text = 1;
  const item = () => ({ id: "r_one", reason: "privacy_hint", rule: `Text ${text}.`, why: "Why.", scope: "machine", review: `seen-${text}`, acknowledged: false }) as RuleListPage["items"][number];
  const held = { heldBack: [{ id: "r_one", reason: "privacy_hint" as const }], heldBackCount: 1 };
  return withWindow({
    panel: local(held),
    act: (action) => action.action === "acknowledge" ? local({ ...held, dirty: true }) : local({ commitCount: 4, base: "d".repeat(40) }),
    list: () => ({ items: [item()], nextCursor: null }),
  }, async ({ $, press, poll, server, posts, text: shown }) => {
    await press(OPEN); await press('[data-profile-go="held"]');
    await press('[data-profile-tick="r_one"]');
    expect(($('[data-profile-tick="r_one"]') as HTMLInputElement).checked).toBe(true);
    /* The rule's text changes, and another window records an unrelated rule, which moves the head. */
    text = 2;
    server.panel = local({ ...held, commitCount: 3, base: "c".repeat(40) });
    await poll();
    expect(shown()).toContain("Text 2.");
    expect(($('[data-profile-tick="r_one"]') as HTMLInputElement).checked).toBe(false);
    expect(($("[data-profile-primary]") as HTMLButtonElement).disabled).toBe(true);
    await press("[data-profile-primary]");
    expect(posts).toEqual([]);
    await press('[data-profile-tick="r_one"]');
    await press("[data-profile-primary]");
    expect(posts).toEqual([{ action: "acknowledge", id: "r_one", review: "seen-2" }, { action: "record" }]);
  });
});

test("a rule stopped in another window joins the open list of left-out rules without a new commit", () => {
  let excluded = ["r_one"];
  return withWindow({
    panel: local({ excluded }),
    act: (action) => {
      if (action.action !== "exclude") throw new Error("unexpected action");
      excluded = action.excluded ? [...excluded, action.id].sort() : excluded.filter((id) => id !== action.id);
      return local({ excluded, dirty: true });
    },
    list: () => ({ items: excluded.map((id) => ({ id, reason: "excluded", rule: `Rule ${id}.`, why: null, scope: "machine" })) as RuleListPage["items"], nextCursor: null }),
  }, async ({ $, press, poll, server, posts, text }) => {
    await press(OPEN); await press('[data-profile-go="excluded"]');
    expect($('[data-profile-rule="r_two"]')).toBeNull();
    /* Another window stops a second rule and records nothing: the commit stays where it was. */
    excluded = ["r_one", "r_two"];
    server.panel = local({ excluded, dirty: true });
    await poll();
    expect(text()).toContain("Rule r_two.");
    await press('[data-profile-sync-again="r_two"]');
    expect(posts).toEqual([{ action: "exclude", id: "r_two", excluded: false }]);
    /* A rule synced again from here stays on the page and says so. */
    expect($('[data-profile-rule="r_two"]')!.textContent).toContain(en("profilePage.excluded.back"));
    expect($('[data-profile-sync-again="r_one"]')).not.toBeNull();
  });
});

for (const [page, kind, locale] of [["excluded", "excluded", "en"], ["held", "heldBack", "uk"]] as const) {
  test(`the ${kind} list refreshes once for a missing rule and waits for Retry after a 503`, () => {
    setLocale(locale);
    const refresh = Promise.withResolvers<Response>();
    const requests: string[] = [];
    let ids = ["r_one"];
    const panel = () => kind === "excluded" ? local({ excluded: ids, dirty: true })
      : local({ heldBack: ids.map(id => ({ id, reason: "unsupported_scope" as const })), heldBackCount: ids.length });
    const row = (id: string): RuleListPage["items"][number] => ({
      id, reason: kind === "excluded" ? "excluded" : "unsupported_scope", rule: `Rule ${id}.`, why: null, scope: null,
    });
    return withWindow({
      panel: panel(),
      list: (requested) => {
        requests.push(requested);
        if (requests.length === 2) return refresh.promise;
        return { items: ids.map(row), nextCursor: null };
      },
    }, async ({ $, press, poll, server }) => {
      await press(OPEN); await press(`[data-profile-go="${page}"]`);
      expect(requests).toEqual([kind]);
      ids = ["r_one", "r_two"];
      server.panel = panel();
      await poll();
      expect(requests).toEqual([kind, kind]);
      await poll();
      expect(requests).toEqual([kind, kind]);
      expect($('[data-profile-rule="r_two"]')).toBeNull();
      await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
      await poll(); await poll();
      expect(requests).toEqual([kind, kind]);
      expect($('[data-profile-rule="r_one"]')!.textContent).toContain("Rule r_one.");
      expect($("[data-profile-page] [role=alert]")!.textContent).toBe(translate(locale, "profilePage.list.failed"));
      expect($("button[data-profile-reload]")!.textContent).toBe(translate(locale, "memoryProfile.retry"));
      await press("[data-profile-reload]");
      expect(requests).toEqual([kind, kind, kind]);
      expect($('[data-profile-rule="r_two"]')!.textContent).toContain("Rule r_two.");
      expect($("[data-profile-reload]")).toBeNull();
    });
  });
}

test("the profile is saved as one file, and a refused export saves nothing", () => {
  const saved: { name: string; href: string }[] = [];
  let refuse = true;
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL, click = dom.HTMLAnchorElement.prototype.click;
  URL.createObjectURL = () => "blob:profile"; URL.revokeObjectURL = () => {};
  dom.HTMLAnchorElement.prototype.click = function (this: { download: string; href: string }) { saved.push({ name: this.download, href: this.href }); };
  return withWindow({ panel: local({ dirty: true }), exported: () => refuse ? Response.json({ code: "git_deadline" }, { status: 503 }) : new Response(new Uint8Array(2048)) }, async ({ $, press, page, text }) => {
    await press(OPEN); await press('[data-profile-go="transfer"]');
    expect($('[data-profile-later="import"] button')).toBeNull();
    await press('[data-profile-go="save"]');
    expect(text()).toContain(en("profilePage.save.dirty"));
    await press("[data-profile-primary]");
    expect($("[data-profile-foot] [role=alert]")!.textContent).toBe(en("profilePage.save.failed"));
    expect(saved).toEqual([]);
    refuse = false;
    await press("[data-profile-primary]");
    expect(saved).toEqual([{ name: "memory-profile.bundle", href: "blob:profile" }]);
    expect(page()).toBe("saved");
    expect(text()).toContain("2");
    await press("[data-profile-primary]");
    expect(page()).toBe("local");
  }).finally(() => { URL.createObjectURL = create; URL.revokeObjectURL = revoke; dom.HTMLAnchorElement.prototype.click = click; });
});

test("a page about the profile gives way to the panel once the profile is gone", () => withWindow({ panel: local() }, async ({ press, poll, server, page }) => {
  await press(OPEN); await press('[data-profile-go="storage"]');
  expect(page()).toBe("storage");
  server.panel = NONE;
  await poll();
  expect(page()).toBe("none");
}));
