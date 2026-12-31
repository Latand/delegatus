"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { PanelActivePage, PanelLocatedRule, PanelPage, PanelPass, PanelRule, PanelScope, PanelVersion, RoleMemoryPanelView } from "@/lib/memory/rolePanel";

/* The learned rules of one project as the window and its menu row read them:
   bounded pages (docs/design/role-memory-panel-reads.md), one request at a
   time per project, shared by every reader. A reader says which lists it
   draws; the store reads those that are missing or older than the overview
   and keeps what it held until the newer list is whole. */

/** Names one read: `overview`, `active|<scope>`, `left|<scope>`, `versions|<rule id>`, `rule|<ids>`, `passes`, `schedule`. */
export type ReadKey = string;
export const readKey = (kind: "active" | "left" | "versions" | "rule", target: string): ReadKey => `${kind}|${target}`;

/** A list as far as it was read. `read` is false until its first page arrived. */
export interface Rows<T> { items: T[]; more: boolean; read: boolean; pages: number }
export interface LevelReading extends PanelScope {
  /** What a launch spends on the level; null until its rules were read. */
  chars: number | null;
  /** Newest first, as the window draws them. */
  active: Rows<PanelRule>;
  left: Rows<PanelRule>;
}
export interface RulesReading {
  project: string; enabled: boolean; pausedBy?: "memorySource";
  scopes: LevelReading[];
  /** Rules read by id, for a link or a topic, with the level that holds each. */
  located: PanelLocatedRule[];
  curation: { lastAt: string | null; nextAt?: string | null; passes: Rows<PanelPass> };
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
const KEPT_LOOKUPS = 32;
/** Rules that keep changing under a list leave it as it was until the next poll. */
const RESTARTS = 5;
export const RULES_PER_LOOKUP = 24;

export const NO_ROWS: Rows<never> = { items: [], more: false, read: false, pages: 0 };

/** The reading as `press` leaves it, as far as the client can tell. */
export function predictedRules(view: RulesReading, press: RulePress): RulesReading {
  const { action, id, at } = press;
  if (action === "revert-pass") return view;
  const change = (rows: Rows<PanelRule>, items: PanelRule[]): Rows<PanelRule> => ({ ...rows, items });
  if (action === "revert") {
    const { version, rule: target } = press;
    if (!version || !target) return view;
    const revise = (rule: PanelRule) => rule.id === target.id ? { ...rule, rule: version.rule, why: version.why, hints: version.hints } : rule;
    return { ...view, located: view.located.map(entry => ({ ...entry, rule: revise(entry.rule) })),
      scopes: view.scopes.map(scope => [scope.active, scope.left].some(rows => rows.items.some(rule => rule.id === target.id))
        ? { ...scope, active: change(scope.active, scope.active.items.map(revise)), left: change(scope.left, scope.left.items.map(revise)) } : scope) };
  }
  const moved = (rule: PanelRule): PanelRule => {
    const { reason: _reason, counterpart: _counterpart, ...kept } = rule;
    return action === "delete" ? { ...kept, state: "archived", reason: "deleted", changedAt: at } : { ...kept, state: "active", changedAt: at };
  };
  const from = action === "delete" ? "active" : "left", to = action === "delete" ? "left" : "active";
  const located = view.located.map(entry => entry.rule.id === id && (entry.rule.state === "active") === (from === "active") ? { ...entry, rule: moved(entry.rule) } : entry);
  return { ...view, located, scopes: view.scopes.map(scope => {
    const held = scope[from].items.find(rule => rule.id === id);
    const rule = held ?? (press.scope === scope.scope && !scope[to].items.some(other => other.id === id) ? press.rule : undefined);
    if (!rule) return scope;
    const step = action === "delete" ? -1 : 1;
    return { ...scope, activeCount: Math.max(0, scope.activeCount + step), leftCount: Math.max(0, scope.leftCount - step),
      [from]: change(scope[from], scope[from].items.filter(other => other.id !== id)),
      [to]: change(scope[to], [moved(rule), ...scope[to].items]) };
  }) };
}

interface Held { stamp: string; items: unknown[]; next: string | null; pages: number; chars?: number }
interface Snapshot { reading: RulesReading | null; served: RulesReading | null; failed: ReadonlySet<ReadKey>; saveFailed: boolean | "conflict"; lists: ReadonlyMap<ReadKey, Held> }
class ChangedDuringRead extends Error {}

/** Only a whole answer is drawn; anything else reads as a failed read. */
function overviewOf(value: unknown): RoleMemoryPanelView {
  const view = value as RoleMemoryPanelView | null;
  if (!view || typeof view.enabled !== "boolean" || !Array.isArray(view.curation?.passes) || !Array.isArray(view.scopes)
    || !view.scopes.every(scope => Number.isSafeInteger(scope?.activeCount) && Number.isSafeInteger(scope.leftCount))) throw new Error("role memory answer");
  return view;
}
function pageOf(value: unknown): PanelPage<unknown> & Partial<PanelActivePage> {
  const page = value as PanelPage<unknown> & Partial<PanelActivePage> | null;
  if (!page || !Array.isArray(page.items) || (page.next !== null && typeof page.next !== "string")) throw new Error("role memory page");
  return page;
}

const levelStamp = (scope: Pick<PanelScope, "revision" | "activeCount">) => `${scope.revision}:${scope.activeCount}`;
const rowId = (row: unknown) => (row as { id?: string }).id ?? (row as PanelLocatedRule).rule.id;

class ProjectRules {
  private overview: RoleMemoryPanelView | null = null;
  private lists = new Map<ReadKey, Held>();
  /** A newer copy of a list that is still being read. */
  private drafts = new Map<ReadKey, Held>();
  private nextAt: { stamp: string; at: string | null } | null = null;
  private failed = new Set<ReadKey>();
  /** Failed or restless reads that wait for the next poll or for Retry. */
  private waiting = new Set<ReadKey>();
  private restarts = 0;
  private due = false;
  private live = false;
  private presses: (RulePress & { seq: number })[] = [];
  private saveFailed: Snapshot["saveFailed"] = false;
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
    let saved = false, pendingQuestion = false;
    try {
      const response = await fetch("/api/role-memory", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: this.project, action: press.action, ruleId: press.id }) });
      saved = response.ok;
      if (response.status === 409 && press.action === "delete") {
        pendingQuestion = (await response.json()).error === "RULE_CONFLICT_PENDING";
      }
    } catch { /* The refusal below says it. */ }
    this.presses = this.presses.filter(held => held.seq !== seq);
    this.saveFailed = pendingQuestion ? "conflict" : !saved;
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
    const before = this.served();
    if (!before || !this.overview) return;
    const after = predictedRules(before, press);
    this.overview = { ...this.overview, scopes: this.overview.scopes.map((scope, index) => ({ ...scope, activeCount: after.scopes[index]!.activeCount, leftCount: after.scopes[index]!.leftCount })) };
    const put = (key: ReadKey, items: unknown[]) => { const held = this.lists.get(key); if (held) this.lists.set(key, { ...held, stamp: "", items }); };
    after.scopes.forEach((scope, index) => {
      if (scope === before.scopes[index]) return;
      put(readKey("active", scope.scope), scope.active.items); put(readKey("left", scope.scope), scope.left.items);
    });
    const located = new Map(after.located.map(entry => [entry.rule.id, entry]));
    for (const [key, held] of this.lists) if (key.startsWith("rule|")) put(key, held.items.map(item => located.get(rowId(item)) ?? item));
  }

  private rows<T>(key: ReadKey): Rows<T> {
    const held = this.lists.get(key);
    return held ? { items: held.items as T[], more: held.next !== null, read: true, pages: held.pages } : NO_ROWS;
  }

  private served(): RulesReading | null {
    const view = this.overview;
    if (!view) return null;
    const known = new Set(view.curation.passes.map(pass => pass.id));
    const older = this.rows<PanelPass>("passes");
    return { project: view.project, enabled: view.enabled, ...(view.pausedBy ? { pausedBy: view.pausedBy } : {}),
      scopes: view.scopes.map(scope => ({ ...scope, chars: this.lists.get(readKey("active", scope.scope))?.chars ?? null,
        active: this.rows(readKey("active", scope.scope)), left: this.rows(readKey("left", scope.scope)) })),
      located: [...this.lists].flatMap(([key, held]) => key.startsWith("rule|") ? held.items as PanelLocatedRule[] : []),
      curation: { lastAt: view.curation.lastAt, ...(this.nextAt ? { nextAt: this.nextAt.at } : {}),
        passes: { read: true, pages: older.pages, more: older.read ? older.more : view.curation.next !== null,
          items: [...view.curation.passes, ...older.items.filter(pass => !known.has(pass.id))] } } };
  }

  private publish() {
    const served = this.served();
    this.snapshot = { served, reading: served && this.presses.reduce(predictedRules, served), failed: new Set(this.failed), saveFailed: this.saveFailed, lists: new Map(this.lists) };
    for (const listener of this.listeners) listener();
  }

  private levels() { return this.overview!.scopes.map(scope => `${scope.scope}=${levelStamp(scope)}`).join("|"); }

  /** What the overview says a list should look like; null when it no longer names its level. */
  private stampOf(want: RuleWant): string | null {
    if (want.stamp !== undefined) return want.stamp;
    if (want.key === "passes") return `${this.overview!.curation.next}:${this.undone}`;
    if (want.key.startsWith("rule|")) return this.levels();
    const scope = this.overview!.scopes.find(candidate => candidate.scope === want.key.slice(want.key.indexOf("|") + 1));
    return !scope ? null : want.key.startsWith("active|") ? levelStamp(scope) : `${levelStamp(scope)}:${scope.leftCount}`;
  }

  private task(): { key: ReadKey; want?: RuleWant; stamp?: string } | null {
    if (this.due && !this.waiting.has("overview")) return { key: "overview" };
    if (!this.overview) return null;
    const wants = [...this.wants.values()].flat();
    for (const want of wants) {
      if (want.key === "schedule" || this.waiting.has(want.key)) continue;
      if (want.key === "passes" && this.overview.curation.next === null) continue;
      const stamp = this.stampOf(want), held = this.lists.get(want.key);
      if (stamp === null || (held?.stamp === stamp && (held.next === null || held.pages >= want.pages))) continue;
      return { key: want.key, want, stamp };
    }
    const stamp = `${this.levels()}:${this.overview.curation.lastAt}`;
    return wants.some(want => want.key === "schedule") && !this.waiting.has("schedule") && this.nextAt?.stamp !== stamp ? { key: "schedule", stamp } : null;
  }

  private pump() {
    const task = this.live ? this.task() : null;
    if (this.flight) {
      /* The next pass takes the longest to work out and gives way to rules the reader asked for. */
      if (this.flight.key === "schedule" && task && task.key !== "schedule") this.flight.abort.abort();
      return;
    }
    if (!task) return;
    const flight = this.flight = { key: task.key, abort: new AbortController() };
    let expired = false;
    const timeout = setTimeout(() => { expired = true; flight.abort.abort(); }, READ_MS);
    const read = task.key === "overview" ? this.readOverview(flight.abort.signal)
      : task.key === "schedule" ? this.readSchedule(task.stamp!, flight.abort.signal)
      : this.readPage(task.want!, task.stamp!, flight.abort.signal);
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
    const query = new URLSearchParams({ project: this.project, panel, ...(target ? { target } : {}), ...(cursor ? { cursor } : {}) });
    const response = await fetch(`/api/role-memory?${query}`, { cache: "no-store", signal });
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
    for (const key of this.lists.keys()) if (/^(?:active|left)\|/.test(key) && !listed.has(key.slice(key.indexOf("|") + 1))) this.lists.delete(key);
  }

  private async readSchedule(stamp: string, signal: AbortSignal) {
    const { nextAt } = await this.get("schedule", "", "", signal) as { nextAt?: string | null };
    this.nextAt = { stamp, at: nextAt ?? null };
  }

  private async readPage(want: RuleWant, stamp: string, signal: AbortSignal) {
    const { key } = want, held = this.lists.get(key), draft = this.drafts.get(key);
    const from = held?.stamp === stamp ? held : draft?.stamp === stamp ? draft : null;
    const bar = key.indexOf("|");
    const [kind, target] = bar < 0 ? [key, ""] : [key.slice(0, bar), key.slice(bar + 1)];
    const cursor = from ? from.next! : key === "passes" ? this.overview!.curation.next! : "";
    const page = pageOf(await this.get(kind, target, cursor, signal));
    const known = new Set(from?.items.map(rowId));
    const list: Held = { stamp, items: [...from?.items ?? [], ...page.items.filter(item => !known.has(rowId(item)))], next: page.next, pages: (from?.pages ?? 0) + 1,
      ...(page.chars ?? from?.chars) === undefined ? {} : { chars: page.chars ?? from?.chars } };
    /* The level moved on after the overview was read; the overview follows it. */
    if (kind === "active" && levelStamp({ revision: page.revision!, activeCount: page.count! }) !== stamp) throw new ChangedDuringRead();
    /* Lookups and earlier texts are kept for the last few rules the reader asked about. */
    const asked = [...this.lists.keys()].filter(other => /^(?:rule|versions)\|/.test(other) && other !== key);
    for (const old of asked.slice(0, Math.max(0, asked.length - KEPT_LOOKUPS))) this.lists.delete(old);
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
