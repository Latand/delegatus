import { setSystemTime } from "bun:test";
import { act } from "react";
import { Window } from "happy-dom";
import { installActEnv } from "@/test-helpers/actEnv";
import type { MemoryProfileView } from "@/lib/memory/profileTypes";
import type { RuleView, ScopeView } from "@/lib/memory/roleTypes";
import { askedOf, pressedView, rolePanelAnswer, type SampleRule, type SampleView } from "./rolePanel.fixture";

/* The learned rules window over a server that keeps what it was told and
   holds a reading until the test lets it go. Import it before anything that
   loads React's DOM. */

export const dom = new Window({ url: "http://localhost/" });
/** Lines and levels that wait to come into view. */
const waiting = new Map<() => void, Element>();
class Observer {
  private runs: (() => void)[] = [];
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(element: Element) { const run = () => this.callback([{ isIntersecting: true }]); this.runs.push(run); waiting.set(run, element); }
  disconnect() { for (const run of this.runs) waiting.delete(run); }
}
let phone = false;
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Node: dom.Node, CustomEvent: dom.CustomEvent, IntersectionObserver: Observer });
dom.HTMLElement.prototype.scrollIntoView = () => {};
(dom as unknown as { matchMedia: unknown }).matchMedia = (media: string) => ({ matches: phone, media, addEventListener() {}, removeEventListener() {} });
installActEnv();
/* React asks once, as it loads, whether there is a document to type into. */
const { createRoot } = await import("react-dom/client");

/* The clock of every sample: it stands at this instant while a window is mounted, and runs again afterwards. */
let now = new Date(2026, 9, 14, 12);
/** Sets the clock for the samples that are made next, and gives back the way to the usual one. */
export function clockAt(at: Date): () => void { const before = now; now = at; return () => { now = before; }; }
/** The same time of day so many calendar days ago; a part of a day is hours before that. Days are counted where the reader is, so a change of the clocks moves none of them. */
export function ago(days: number): string {
  const whole = Math.trunc(days), at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - whole, now.getHours(), now.getMinutes(), now.getSeconds());
  return new Date(at.getTime() - (days - whole) * 86_400_000).toISOString();
}
export const ahead = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
export const rule = (id: string, extra: Partial<SampleRule> = {}): SampleRule => ({ id, rule: `Rule ${id} says what to do.`, why: `Reason of ${id}.`, state: "active", hints: [], roleId: "builder",
  fixRound: false, stageId: "build", fresh: false, createdAt: ago(60), changedAt: ago(60), curatedAt: ago(1), ...extra });
export const many = (prefix: string, count: number, extra: (index: number) => Partial<SampleRule> = () => ({})) => Array.from({ length: count }, (_, index) => rule(`${prefix}${String(index).padStart(2, "0")}`, { createdAt: ago(60 + index), ...extra(index) }));
export const level = (scope: string, active: RuleView[], left: RuleView[] = [], more: Partial<ScopeView> = {}): ScopeView => {
  const kind = scope === "machine" ? "machine" : scope.split(":")[0] as ScopeView["kind"];
  return { scope, kind, roleId: kind === "role" || kind === "swarm" ? scope.split(":").at(-1)! : null, revision: 1, chars: 40, bound: 15_000, addedToday: 0, active, left, ...more };
};
export const pass = (id: string, extra: Partial<NonNullable<SampleView["curation"]>["passes"][number]> = {}) => ({ id, state: "succeeded" as const, claimedAt: ago(1), endedAt: ago(1), failure: null,
  counts: { calls: 1, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 }, ...extra });

export interface Read { panel: string | null; /** What stood in the request's address. */ url: string; query: URLSearchParams; project: string; signal: AbortSignal; answer: (response?: Response) => Promise<void> }
export interface Mounted {
  reads: Read[]; open: () => Read[]; busiest: () => number; posts: { action: string; ruleId: string }[]; profileCalls: string[];
  server: { view: SampleView; page: number; hold: (read: Read) => boolean; refuse: (read: Read) => boolean; refusePress: (body: { action: string; ruleId: string }) => boolean | Promise<boolean>; empty?: (read: Read) => object | null; profile: Partial<MemoryProfileView> | number };
  settle: (ms?: number) => Promise<void>; poll: () => Promise<void>; expire: () => Promise<void>;
  /** Brings into view what waits for it, inside `within`. */
  scroll: (within?: string) => Promise<void>;
  show: (element: React.ReactNode) => Promise<void>; press: (selector: string) => Promise<void>; type: (selector: string, value: string) => Promise<void>; choose: (selector: string, value: string) => Promise<void>; key: (key: string) => Promise<void>;
  $: (selector: string) => HTMLElement | null; all: (selector: string) => HTMLElement[]; text: (selector: string) => string; ids: (attr?: string) => string[];
}

export async function withRules(view: SampleView, check: (mounted: Mounted) => Promise<void>, onPhone = false) {
  phone = onPhone;
  /* Presses follow each other, so each takes a moment of its own. */
  let moment = now.getTime();
  setSystemTime(now);
  const original = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const intervals = new Map<unknown, { delay?: number; run: () => void }>(), limits = new Map<unknown, () => void>();
  globalThis.setInterval = ((run: () => void, delay?: number) => { const id = {}; intervals.set(id, { delay, run }); return id; }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => { intervals.delete(id); }) as typeof clearInterval;
  /* The read's own limit runs when the test says so. */
  globalThis.setTimeout = ((run: () => void, delay?: number) => {
    if (delay !== 60_000) return original.setTimeout(run, delay === 250 ? 0 : delay);
    const id = {}; limits.set(id, run); return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => { if (!limits.delete(id)) original.clearTimeout(id as never); }) as typeof clearTimeout;
  const reads: Read[] = [], pending = new Set<Read>(), posts: Mounted["posts"] = [], profileCalls: string[] = [];
  const server: Mounted["server"] = { view, page: 32, hold: () => false, refuse: () => false, refusePress: () => false, profile: {} };
  let busiest = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/memory-profile") return Response.json({ state: "none", profile: null, pausedBy: null });
    if (url.pathname === "/api/role-memory/profile") {
      profileCalls.push(init?.method ?? "GET");
      return typeof server.profile === "number" ? Response.json({}, { status: server.profile }) : Response.json({ project: server.view.project, locale: "en", enabled: true, model: "claude-opus-5-6", ruleCount: 1, stale: false, changes: { added: 0, rewritten: 0, removed: 0 }, overall: null, slices: [], run: null, ...server.profile });
    }
    const sent: unknown = init?.method === "POST" ? JSON.parse(String(init.body)) : null, question = askedOf(String(input), sent);
    if (!question) {
      const body = sent as { action: string; ruleId: string };
      posts.push({ action: body.action, ruleId: body.ruleId });
      if (await server.refusePress(body)) return Response.json({ error: "refused" }, { status: 500 });
      server.view = pressedView(server.view, body.action, body.ruleId, new Date().toISOString());
      setSystemTime(new Date(++moment));
      return Response.json({ rule: { id: body.ruleId } });
    }
    const query = question, signal = init!.signal!;
    return await new Promise<Response>((resolve, reject) => {
      const answered = () => { const empty = server.empty?.(read); return empty ? Response.json(empty) : rolePanelAnswer(server.view, sent ? query : String(input), server.page); };
      const read: Read = { panel: query.get("panel"), url: url.href, query, project: query.get("project")!, signal,
        answer: async (response) => { await act(async () => { pending.delete(read); resolve(response ?? answered()); await new Promise(done => original.setTimeout(done, 5)); }); } };
      reads.push(read); pending.add(read);
      busiest = Math.max(busiest, [...pending].filter(other => other.project === read.project).length);
      signal.addEventListener("abort", () => { pending.delete(read); reject(new DOMException("aborted", "AbortError")); }, { once: true });
      if (server.hold(read)) return;
      pending.delete(read);
      resolve(server.refuse(read) ? Response.json({ error: "unavailable" }, { status: 503 }) : answered());
    });
  }) as unknown as typeof fetch;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const settle = (ms = 20) => act(async () => { await new Promise(resolve => original.setTimeout(resolve, ms)); });
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
  const found = (selector: string) => { const target = $(selector); if (!target) throw new Error(`nothing at ${selector}`); return target; };
  const set = (selector: string, value: string, event: string) => act(async () => {
    const field = found(selector) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(field.tagName === "SELECT" ? dom.HTMLSelectElement.prototype : dom.HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.Event(event, { bubbles: true }) as unknown as Event);
  });
  try {
    await check({ reads, open: () => [...pending], busiest: () => busiest, posts, profileCalls, server, settle, $,
      poll: async () => { await act(async () => { for (const timer of [...intervals.values()]) if (timer.delay === 15_000) timer.run(); }); await settle(); },
      expire: async () => { await act(async () => { for (const [id, run] of [...limits]) { limits.delete(id); run(); } }); await settle(); },
      scroll: async (within) => { await act(async () => { for (const [run, element] of [...waiting]) if (!within || element.closest(within)) run(); }); await settle(); },
      show: async (element) => { await act(async () => { root.render(element); }); await settle(); },
      press: async (selector) => { const target = found(selector); await act(async () => { target.focus(); target.click(); }); await settle(); },
      type: async (selector, value) => { await set(selector, value, "input"); await settle(60); }, choose: async (selector, value) => { await set(selector, value, "change"); await settle(); },
      key: async (key) => { await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); }); await settle(); },
      all: (selector) => [...document.querySelectorAll<HTMLElement>(selector)], text: (selector) => $(selector)?.textContent ?? "",
      ids: (attr = "data-learned-rule") => [...document.querySelectorAll(`[data-rules-layer]:not([hidden]) [${attr}]`)].map(row => row.getAttribute(attr)!) });
  } finally {
    await act(async () => { root.unmount(); }); await settle(); host.remove(); waiting.clear();
    Object.assign(globalThis, original); phone = false; setSystemTime();
  }
}
