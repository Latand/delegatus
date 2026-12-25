"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { PanelLocatedRule, PanelPage, PanelPass, PanelRule, PanelScope, PanelVersion, RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import type { PanelChange, PanelChangeEntry } from "@/lib/memory/ruleChanges";
import type { LevelNumbers, PanelNumbers, RuleListQuery } from "@/lib/memory/rulePanelLists";

/* The learned rules of one project as the window and its menu row read them:
   bounded pages (docs/design/role-memory-panel-reads.md), one request at a
   time per project, shared by every reader. A reader says which lists it
   draws; the store reads those that are missing or older than the overview
   and keeps what it held until the newer list is whole. */

/** Names one read: `overview`, or a kind with what it is asked about: `rules|<query>`, `active|<scope>`,
    `versions|<rule id>`, `rule|<ids>`, `changes|<filter>`, `run|<pass id> <kind of change>`. */
export type ReadKey = string;
export const readKey = (kind: "active" | "versions" | "rule" | "changes" | "run", target: string): ReadKey => `${kind}|${target}`;
/** One list of rules; equal lists have equal names. */
export const rulesKey = ({ list, order, only, scope, search }: RuleListQuery): ReadKey =>
  `rules|${new URLSearchParams({ list, order, ...(only ? { only } : {}), ...(scope ? { target: scope } : {}), ...(search ? { q: search } : {}) })}`;

/** A list as far as it was read. `read` is false until its first page arrived. */
export interface Rows<T> { items: T[]; more: boolean; read: boolean; pages: number }
/** What the window's first screen stands on: the levels with their counts, the week in numbers and the curator. No rule is in it. */
export interface RulesReading {
  project: string; enabled: boolean; pausedBy?: "memorySource";
  scopes: PanelScope[];
  numbers?: PanelNumbers;
  /** `passes` are the latest runs; `more` says that older ones are kept too. The feed tells what each did. */
  curation: { lastAt: string | null; nextAt?: string | null; running: boolean; passes: PanelPass[]; more: boolean };
}
export type RuleAction = "delete" | "restore" | "revert" | "revert-pass";
/** What the reader pressed, with the rule or text it was pressed on: neither has to be in a list that was read. */
export interface RulePress { action: RuleAction; id: string; at: string; scope?: string; rule?: PanelRule; version?: PanelVersion }
/** One list a reader draws and how many of its pages. `stamp` is given where the overview cannot tell that the list changed. */
export interface RuleWant { key: ReadKey; pages: number; stamp?: string }

const POLL_MS = 15_000;
/** A loaded server can take longer than a poll; its answer is still worth waiting for. */
const READ_MS = 60_000;
/** Projects whose last reading is kept while no surface shows them. */
const KEPT_PROJECTS = 8;
/** Lists nobody draws now that are kept for a way back. */
const KEPT_LISTS = 48;
/** Rules that keep changing under a list leave it as it was until the next poll. */
const RESTARTS = 5;
export const RULES_PER_LOOKUP = 24;

export const NO_ROWS: Rows<never> = { items: [], more: false, read: false, pages: 0 };

/** One list as it is held: its pages so far, and what the pages said beside their items. */
export interface HeldList {
  stamp: string; items: unknown[]; next: string | null; pages: number;
  /** What a launch spends on the level of an `active` list. */
  chars?: number;
  /** For a search: how many rules match, and whether that is all of them. */
  matches?: number; complete?: boolean;
  /** Everything one curator run did of a kind. */
  count?: number;
}
export type Lists = ReadonlyMap<ReadKey, HeldList>;
export function rowsOf<T>(lists: Lists, key: ReadKey): Rows<T> {
  const held = lists.get(key);
  return held ? { items: held.items as T[], more: held.next !== null, read: true, pages: held.pages } : NO_ROWS;
}

/** Added within the week that the numbers count, or reworded within it. A rule is one of them at most. */
export const isNew = (rule: PanelRule, since: string) => rule.createdAt >= since;
export const isReworded = (rule: PanelRule, since: string) => !isNew(rule, since) && !!rule.worded && rule.worded.at >= since;

export interface Held { overview: RoleMemoryPanelView; lists: Lists }

/** One rule fewer in each number it counted in, or one more with a step of -1. */
const taken = (rule: PanelRule, since: string, step: number) => <T extends LevelNumbers>(counted: T): T => ({ ...counted, added: counted.added - (isNew(rule, since) ? step : 0),
  reworded: counted.reworded - (isReworded(rule, since) ? step : 0), marked: counted.marked - (rule.mark ? step : 0) });

/** What is held as `press` leaves it, as far as the client can tell. Undoing a run changes what only the server knows. */
export function predictedRules(held: Held, press: RulePress): Held {
  const { action, id, at, rule: target, scope: level } = press;
  if (action === "revert-pass") return held;
  const lists = new Map(held.lists);
  const put = (key: ReadKey, items: unknown[], more: Partial<HeldList> = {}) => lists.set(key, { ...lists.get(key)!, ...more, items });
  if (action === "revert") {
    const { version } = press;
    if (!version || !target) return held;
    const revise = (rule: PanelRule): PanelRule => rule.id !== target.id ? rule : { ...rule, rule: version.rule, why: version.why, hints: version.hints, worded: { at, by: "operator" } };
    for (const [key, { items }] of held.lists) {
      if (/^(?:rules|rule)\|/u.test(key) && (items as PanelLocatedRule[]).some(entry => entry.rule.id === target.id)) put(key, (items as PanelLocatedRule[]).map(entry => ({ ...entry, rule: revise(entry.rule) })));
    }
    /* Its words are of today now, so the week counts it among the reworded. */
    const since = held.overview.numbers?.since ?? "", told = <T extends LevelNumbers>(counted: T): T => taken(revise(target), since, -1)(taken(target, since, 1)(counted));
    return { lists, overview: { ...held.overview, scopes: held.overview.scopes.map(scope => scope.scope === level ? { ...scope, week: told(scope.week) } : scope),
      ...(held.overview.numbers ? { numbers: told(held.overview.numbers) } : {}) } };
  }
  if (!target || !level || !held.overview.scopes.some(scope => scope.scope === level)) return held;
  const gone = action === "delete", since = held.overview.numbers?.since ?? "";
  const settle = ({ reason: _reason, counterpart: _counterpart, removed: _removed, ...kept }: PanelRule): PanelRule =>
    gone ? { ...kept, state: "archived", reason: "deleted", changedAt: at, removed: { at, by: "operator" } } : { ...kept, state: "active", changedAt: at };
  const after = settle(target);
  const change: PanelChangeEntry = { kind: "change", at, change: { did: gone ? "removed" : "restored", at, by: "operator", scope: level, id, rule: target.rule, why: target.why, state: after.state, ...(gone ? { reason: "deleted" as const } : {}) } };
  const restate = (item: PanelChange) => item.id === id ? { ...item, state: after.state } : item;
  for (const [key, list] of held.lists) {
    const cut = `${key}|`.indexOf("|"), kind = key.slice(0, cut), asked = key.slice(cut + 1);
    if (kind === "rule") put(key, (list.items as PanelLocatedRule[]).map(entry => entry.rule.id === id ? { ...entry, rule: settle(entry.rule) } : entry));
    else if (kind === "run") put(key, (list.items as PanelChange[]).map(restate));
    else if (kind === "changes") {
      const items = (list.items as PanelChangeEntry[]).map((entry): PanelChangeEntry => entry.kind === "change" ? { ...entry, change: restate(entry.change) } : entry.kind === "broken" ? entry
        : { ...entry, run: { ...entry.run, groups: Object.fromEntries(Object.entries(entry.run.groups).map(([did, group]) => [did, { ...group, items: group.items.map(restate) }])) } });
      put(key, asked === "" || asked === "removed" ? [change, ...items] : items);
    } else if (kind === "rules") {
      const query = new URLSearchParams(asked), only = query.get("only"), words = (query.get("q") ?? "").toLocaleLowerCase().split(/\s+/u).filter(Boolean);
      const items = list.items as PanelLocatedRule[], without = items.filter(entry => entry.rule.id !== id);
      const joins = (query.get("list") === "removed") === gone;
      if (!joins) { if (without.length < items.length) put(key, without, list.matches === undefined ? {} : { matches: list.matches - 1 }); continue; }
      /* A line of the feed knows the rule's words alone; the list reads the rest of it. */
      if (!after.createdAt) continue;
      const text = `${after.rule}\n${after.why}`.toLocaleLowerCase();
      if (query.get("target") && query.get("target") !== level || !words.every(word => text.includes(word))
        || only === "new" && !isNew(after, since) || only === "reworded" && !isReworded(after, since) || only === "marked" && !after.mark) continue;
      const oldest = query.get("order") === "oldest";
      const index = gone ? 0 : without.findIndex(({ rule }) => oldest ? rule.createdAt > after.createdAt : rule.createdAt < after.createdAt);
      /* A rule older or newer than every one read stands on a page that is not here yet. */
      if (index < 0 && list.next !== null) continue;
      const place = index < 0 ? without.length : index;
      put(key, [...without.slice(0, place), { scope: level, rule: after }, ...without.slice(place)], list.matches === undefined ? {} : { matches: list.matches + 1 });
    }
  }
  const step = gone ? 1 : -1, { numbers } = held.overview;
  const less = taken(target, since, step);
  const wasRemoved = gone || !target.removed || target.removed.at >= since;
  return { lists, overview: { ...held.overview,
    scopes: held.overview.scopes.map(scope => scope.scope !== level ? scope : { ...scope, activeCount: Math.max(0, scope.activeCount - step), leftCount: Math.max(0, scope.leftCount + step), week: less(scope.week) }),
    ...(numbers ? { numbers: { ...less(numbers), removed: numbers.removed + (wasRemoved ? step : 0), removedInAll: numbers.removedInAll + step } } : {}) } };
}

interface Snapshot { reading: RulesReading | null; served: RulesReading | null; failed: ReadonlySet<ReadKey>; saveFailed: boolean; lists: Lists }
class ChangedDuringRead extends Error {}

/** Only a whole answer is drawn; anything else reads as a failed read. */
function overviewOf(value: unknown): RoleMemoryPanelView {
  const view = value as RoleMemoryPanelView | null;
  if (!view || typeof view.enabled !== "boolean" || !Array.isArray(view.curation?.passes) || !Array.isArray(view.scopes)
    || !view.scopes.every(scope => Number.isSafeInteger(scope?.activeCount) && Number.isSafeInteger(scope.leftCount) && !!scope.week)) throw new Error("role memory answer");
  return view;
}
type Page = PanelPage<unknown> & Pick<HeldList, "chars" | "matches" | "complete" | "count"> & { revision?: number };
function pageOf(value: unknown): Page {
  const page = value as Page | null;
  if (!page || !Array.isArray(page.items) || (page.next !== null && typeof page.next !== "string")) throw new Error("role memory page");
  return page;
}

/** What a level's rows depend on: its rules and what agents reported of them. */
const rowsStamp = (scope: PanelScope) => `${levelStamp(scope)}:${scope.leftCount}:${scope.used}`;
const levelStamp = (scope: Pick<PanelScope, "revision" | "activeCount">) => `${scope.revision}:${scope.activeCount}`;
/** What tells one row of a list from another. A run can change one rule twice, in two ways. */
const rowId = (row: unknown): string => {
  const { id, did, rule, run, pass, change, at } = row as { id?: string; did?: string; rule?: PanelRule | string; run?: { id: string }; pass?: { id: string }; change?: PanelChange; at?: string };
  return run ?? pass ? (run ?? pass)!.id : change ? `${at}/${change.did}/${change.id}` : id !== undefined ? `${did ?? ""}/${id}` : (rule as PanelRule).id;
};

class ProjectRules {
  private overview: RoleMemoryPanelView | null = null;
  private lists = new Map<ReadKey, HeldList>();
  /** A newer copy of a list that is still being read. */
  private drafts = new Map<ReadKey, HeldList>();
  private failed = new Set<ReadKey>();
  /** Failed or restless reads that wait for the next poll or for Retry. */
  private waiting = new Set<ReadKey>();
  private restarts = 0;
  private due = false;
  private live = false;
  private presses: (RulePress & { seq: number })[] = [];
  private saveFailed = false;
  private undone = 0;
  private seq = 0;
  private flight: { key: ReadKey; abort: AbortController } | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private listeners = new Set<() => void>();
  private wants = new Map<object, readonly RuleWant[]>();
  snapshot: Snapshot = { reading: null, served: null, failed: new Set(), saveFailed: false, lists: this.lists };

  constructor(private readonly project: string) {}
  get idle() { return !this.listeners.size; }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.live) {
      this.live = this.due = true;
      this.waiting.clear();
      this.timer = setInterval(() => { this.due = true; this.restarts = 0; this.waiting.clear(); this.pump(); }, POLL_MS);
      this.pump();
    }
    return () => {
      this.listeners.delete(listener);
      /* The menu row closes as the window opens: the read it started goes on for the window. */
      setTimeout(() => {
        if (!this.idle || !this.live) return;
        this.live = false; clearInterval(this.timer);
        this.flight?.abort.abort();
      }, 0);
    };
  };

  want(reader: object, wants: readonly RuleWant[] | null) {
    if (wants) this.wants.set(reader, wants); else this.wants.delete(reader);
    this.pump();
  }

  readonly retry = (key: ReadKey) => {
    this.failed.delete(key); this.waiting.delete(key);
    if (key === "overview") this.due = true;
    this.publish(); this.pump();
  };

  /** Removes a rule from the injected list, puts one back or returns to a text.
      Those are drawn at once and a refusal takes back that press alone; undoing
      a curator's pass waits, since the server holds what the pass changed. */
  readonly act = async (press: Omit<RulePress, "at">): Promise<boolean> => {
    const seq = ++this.seq, drawn = { ...press, at: new Date().toISOString(), seq };
    this.presses = [...this.presses, drawn]; this.publish();
    let saved = false;
    try {
      const response = await fetch("/api/role-memory", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: this.project, action: press.action, ruleId: press.id }) });
      saved = response.ok;
    } catch { /* The refusal below says it. */ }
    this.presses = this.presses.filter(held => held.seq !== seq);
    this.saveFailed = !saved;
    if (saved) {
      this.keep(drawn);
      if (press.action === "revert-pass") this.undone++;
      /* The write is newer than any read already out. */
      this.flight?.abort.abort(); this.drafts.clear(); this.due = true;
    }
    this.publish(); this.pump();
    return saved;
  };

  /** Writes a saved press into what is held, so it stays drawn until the lists are read again. */
  private keep(press: RulePress) {
    if (!this.overview) return;
    const after = predictedRules({ overview: this.overview, lists: this.lists }, press);
    this.overview = after.overview;
    for (const [key, list] of after.lists) if (list !== this.lists.get(key)) this.lists.set(key, { ...list, stamp: "" });
  }

  private static reading({ overview }: Held): RulesReading {
    return { project: overview.project, enabled: overview.enabled, ...(overview.pausedBy ? { pausedBy: overview.pausedBy } : {}), scopes: overview.scopes,
      ...(overview.numbers ? { numbers: overview.numbers } : {}),
      curation: { lastAt: overview.curation.lastAt, ...(overview.curation.nextAt === undefined ? {} : { nextAt: overview.curation.nextAt }), running: overview.curation.running ?? false,
        passes: overview.curation.passes, more: overview.curation.next !== null } };
  }

  private publish() {
    const held = this.overview && { overview: this.overview, lists: new Map(this.lists) as Lists };
    const drawn = held && this.presses.reduce(predictedRules, held);
    this.snapshot = { served: held && ProjectRules.reading(held), reading: drawn && ProjectRules.reading(drawn), lists: drawn?.lists ?? new Map(), failed: new Set(this.failed), saveFailed: this.saveFailed };
    for (const listener of this.listeners) listener();
  }


  /** What the overview says a list should look like; null when it no longer names its level. */
  private stampOf(want: RuleWant): string | null {
    const { curation, numbers, scopes } = this.overview!, every = (stamp: (scope: PanelScope) => string) => scopes.map(scope => `${scope.scope}=${stamp(scope)}`).join("|");
    if (want.stamp !== undefined) return want.stamp;
    /* A run tells of itself: it can start, end or break off without a change to a rule, and its undo moves only what it had changed. */
    if (/^(?:changes|run)\|/u.test(want.key)) return `${every(scope => `${levelStamp(scope)}:${scope.leftCount}`)}:${curation.passes[0]?.id}:${curation.passes[0]?.state}:${curation.passes[0]?.endedAt}:${curation.lastAt}:${this.undone}`;
    const query = want.key.startsWith("rules|") ? new URLSearchParams(want.key.slice(6)) : null, level = want.key.startsWith("active|") ? want.key.slice(7) : query?.get("target") ?? null;
    const scope = level === null ? undefined : scopes.find(candidate => candidate.scope === level);
    if (level !== null && !scope) return null;
    if (want.key.startsWith("active|")) return levelStamp(scope!);
    /* A list of the week also changes as the week goes by: what it held falls out of it without a write. */
    const only = query?.get("only"), counted = scope ? scope.week : numbers, week = only === "new" ? counted?.added : only === "reworded" ? counted?.reworded : "";
    return `${scope ? rowsStamp(scope) : every(rowsStamp)}:${week}`;
  }

  private task(): { key: ReadKey; want?: RuleWant; stamp?: string } | null {
    if (this.due && !this.waiting.has("overview")) return { key: "overview" };
    if (!this.overview) return null;
    for (const want of [...this.wants.values()].flat()) {
      if (this.waiting.has(want.key)) continue;
      const stamp = this.stampOf(want), held = this.lists.get(want.key);
      if (stamp === null || (held?.stamp === stamp && (held.next === null || held.pages >= want.pages))) continue;
      return { key: want.key, want, stamp };
    }
    return null;
  }

  private pump() {
    const task = this.live ? this.task() : null;
    if (this.flight || !task) return;
    const flight = this.flight = { key: task.key, abort: new AbortController() };
    let expired = false;
    const timeout = setTimeout(() => { expired = true; flight.abort.abort(); }, READ_MS);
    const read = task.key === "overview" ? this.readOverview(flight.abort.signal) : this.readPage(task.want!, task.stamp!, flight.abort.signal);
    void read.then(() => { this.failed.delete(task.key); if (task.key === "overview") this.saveFailed = false; }, error => {
      if (flight.abort.signal.aborted && !expired) return;
      if (error instanceof ChangedDuringRead) {
        /* The rules moved on: read the overview and the list again, and say nothing. */
        this.drafts.delete(task.key); this.due = true;
        const held = this.lists.get(task.key);
        if (held) this.lists.set(task.key, { ...held, stamp: "" });
        if (++this.restarts > RESTARTS) { this.waiting.add(task.key); if (task.key === "overview") this.due = false; }
        return;
      }
      this.failed.add(task.key); this.waiting.add(task.key);
    }).finally(() => { clearTimeout(timeout); this.flight = null; this.publish(); this.pump(); });
  }

  private async get(panel: string, target: string, cursor: string, signal: AbortSignal): Promise<unknown> {
    const asked = panel === "rules" ? Object.fromEntries(new URLSearchParams(target)) : !target ? {} : panel === "changes" ? { only: target }
      : panel === "run" ? (([id, only]) => ({ target: id!, ...(only ? { only } : {}) }))(target.split(" ")) : { target };
    const question = { project: this.project, panel, ...asked, ...(cursor ? { cursor } : {}) };
    /* What a person typed goes in the body: a URL is written down by servers on its way. */
    const response = await ("q" in question ? fetch("/api/role-memory", { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(question), signal })
      : fetch(`/api/role-memory?${new URLSearchParams(question)}`, { cache: "no-store", signal }));
    /* A cursor is refused once the list it belongs to changed. */
    if (response.status === 400 && cursor) throw new ChangedDuringRead();
    if (!response.ok) throw new Error("role memory read");
    const value: unknown = await response.json();
    signal.throwIfAborted();
    return value;
  }

  private async readOverview(signal: AbortSignal) {
    const first = overviewOf(await this.get("overview", "", "", signal));
    const scopes = [...first.scopes];
    for (let next = first.scopeNext; next;) {
      const page = overviewOf(await this.get("overview", "", next, signal));
      scopes.push(...page.scopes); next = page.scopeNext;
    }
    this.overview = { ...first, scopes }; this.due = false;
    const listed = new Set(scopes.map(scope => scope.scope));
    for (const key of this.lists.keys()) if (key.startsWith("active|") && !listed.has(key.slice(7))) this.lists.delete(key);
  }

  private async readPage(want: RuleWant, stamp: string, signal: AbortSignal) {
    const { key } = want, held = this.lists.get(key), draft = this.drafts.get(key);
    const from = held?.stamp === stamp ? held : draft?.stamp === stamp ? draft : null;
    const bar = key.indexOf("|");
    const [kind, target] = bar < 0 ? [key, ""] : [key.slice(0, bar), key.slice(bar + 1)];
    const cursor = from ? from.next! : "";
    const page = pageOf(await this.get(kind, target, cursor, signal));
    const known = new Set(from?.items.map(rowId));
    const before = from?.items ?? [], chars = page.chars ?? from?.chars;
    /* A page counts the matches from itself on. */
    const list: HeldList = { stamp, items: [...before, ...page.items.filter(item => !known.has(rowId(item)))], next: page.next, pages: (from?.pages ?? 0) + 1,
      ...(chars === undefined ? {} : { chars }), ...(page.matches === undefined ? {} : { matches: before.length + page.matches, complete: page.complete }), ...(page.count === undefined ? {} : { count: page.count }) };
    /* The level moved on after the overview was read; the overview follows it. */
    if (kind === "active" && levelStamp({ revision: page.revision!, activeCount: page.count! }) !== stamp) throw new ChangedDuringRead();
    const drawn = new Set([...this.wants.values()].flatMap(wants => wants.map(want => want.key))), idle = [...this.lists.keys()].filter(other => !drawn.has(other));
    for (const old of idle.slice(0, Math.max(0, idle.length - KEPT_LISTS))) this.lists.delete(old);
    /* A first reading is drawn page by page. A newer one replaces what is on screen when it reaches as far. */
    if (!held || from === held || list.next === null || list.pages >= Math.max(held.pages, Math.min(want.pages, held.pages + 1))) { this.lists.set(key, list); this.drafts.delete(key); }
    else this.drafts.set(key, list);
  }
}

/* The last reading of each project outlives the surface that asked for it: a window opened again draws it at once and refreshes behind it. */
const projects = new Map<string, ProjectRules>();
function rulesOf(project: string): ProjectRules {
  const store = projects.get(project) ?? new ProjectRules(project);
  projects.delete(project); projects.set(project, store);
  for (const [key, held] of projects) { if (projects.size <= KEPT_PROJECTS) break; if (held !== store && held.idle) projects.delete(key); }
  return store;
}

const EMPTY: Snapshot = { reading: null, served: null, failed: new Set(), saveFailed: false, lists: new Map() };
const subscribeNone = () => () => {};

/** One project's rules, shared by the window and the row that opens it. */
export function useProjectRules(project: string | null) {
  const store = useMemo(() => project ? rulesOf(project) : null, [project]);
  const snapshot = useSyncExternalStore(store?.subscribe ?? subscribeNone, () => store?.snapshot ?? EMPTY, () => EMPTY);
  const act = useCallback(async (press: Omit<RulePress, "at">) => store ? store.act(press) : false, [store]);
  const retry = useCallback((key: ReadKey) => store?.retry(key), [store]);
  return { ...snapshot, act, retry, store };
}

/** Keeps `wants` read while the caller is on screen, the first of them first. */
export function useRuleWants(store: ProjectRules | null, wants: readonly RuleWant[]) {
  const reader = useMemo(() => ({}), []);
  const signature = JSON.stringify(wants.map(want => ({ ...want, pages: Math.min(want.pages, 1e6) })));
  useEffect(() => { store?.want(reader, JSON.parse(signature) as RuleWant[]); }, [store, reader, signature]);
  useEffect(() => () => store?.want(reader, null), [store, reader]);
}
