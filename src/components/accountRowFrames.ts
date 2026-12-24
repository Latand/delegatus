import fs from "node:fs";
import path from "node:path";
import type { Browser, Page } from "playwright-core";

import { openFixture } from "@/components/kanban/issue1695BrowserHarness";
import { translate } from "@/lib/i18n";

/*
 * Rendered frames of the account row, for the existing browser drivers
 * (`kanbanBoard.browser.test.tsx` for the dialog at 900 and 1440 px and the
 * widths between, `issue1671Evidence.browser.test.tsx` for the phone at 390).
 * The scene is `scenario=account-row` in the evidence fixture: the real
 * `AccountsPanel` or the real phone screen over the real store, answered by
 * the routes below, which send the shapes `GET /api/accounts` and its siblings
 * send. Account names are invented.
 *
 * Every state names the element that defines it. A frame fails when text
 * leaves its surface or overlaps other text, contrast falls under 4.5:1, a
 * target falls under the floor (44 px on the phone, 24 px on the desktop), a
 * row repeats its name, carries a decimal balance or a credits line outside
 * the 5% rule, a bar's tone disagrees with its number, a status popover leaves
 * the viewport or cuts a line, or the defining element is not whole.
 */

export type RowEngine = "claude" | "codex";
export type RowSet = "core" | "edge";
/** What the project's view serves while a state reads inside a project: the pool, its roles and weekly ceilings, and which readings are over theirs. */
export type ProjectFrame = {
  /** A fenced pool lists `allowed`; an unrestricted one lists every account. */
  allowed?: string[];
  fallback?: string[];
  stored?: Record<string, number>;
  over?: { accountId: string; window: string; usedPercent: number; ceiling: number; resetsInHours: number | null }[];
  ignored?: boolean;
  next?: string | null;
};
/** The operator's reserve a state shows on an account, as `GET /api/accounts` sends it (`AccountReserveView`), times in hours from now. */
export type ReserveFrame = {
  shape: "ceiling" | "pace";
  percent: number;
  daytime?: { start: number; end: number } | null;
  active?: boolean;
  pacePerDay?: number | null;
  todaySpend?: number | null;
  blocks?: boolean;
  untilInHours?: number | null;
  /** The weekly used percent the state puts on the account's own reading. */
  used?: number;
};
type Raw = Record<string, unknown> & { id: string; label: string };
type Model = Record<RowEngine, { active: string; accounts: Raw[]; inactive?: Raw[] }>;

const HOUR = 3_600;
const DAY = 24 * HOUR;
const clock = () => Math.floor(Date.now() / 1000);

/** The accounts of one set, as `GET /api/accounts` sends them; `hidden` adds the accounts the operator hid. */
export function accountRowModel(set: RowSet, hidden = false): Model {
  const model = rowModel(set);
  if (!hidden) return model;
  const signedIn = (plan: string) => ({ authPresent: true, authHealth: "authenticated", auth: { state: "authenticated", plan }, plan, kind: "managed", loginPending: false, loginState: "authenticated", deviceAuth: null, limits: null });
  const signedOut = { authPresent: false, authHealth: "signed_out", auth: { state: "signed_out", plan: null }, kind: "managed", loginPending: false, loginState: "idle", deviceAuth: null, limits: null };
  // One whose sign-in still holds (Show), one whose subscription ended (Sign in).
  model.claude.inactive = [{ id: "old-team", label: "old-team", ...signedIn("max") }, { id: "lapsed", label: "lapsed", ...signedOut }];
  model.codex.inactive = [{ id: "spare-plus", label: "spare-plus", ...signedIn("plus") }, { id: "expired-seat", label: "expired-seat", ...signedOut }];
  return model;
}

function rowModel(set: RowSet): Model {
  const NOW = clock();
  const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();
  const week = (left: number, resetsIn: number) => ({ usedPercent: 100 - left, resetsAt: NOW + resetsIn, windowMinutes: 10_080, observedAt: NOW - 8 * 60, source: "account" });
  const session = (left: number, resetsIn: number) => ({ usedPercent: 100 - left, resetsAt: NOW + resetsIn, windowMinutes: 300, observedAt: NOW - 8 * 60, source: "account" });
  const tier = (name: string, label: string, left: number, resetsIn: number) => ({ ...week(left, resetsIn), tier: name, label });
  const fresh = (windows: Record<string, unknown>) => ({ state: "fresh", session: null, weekly: null, checkedAt: iso(8 * 60), ...windows });
  const signedIn = (plan: string) => ({ authPresent: true, authHealth: "authenticated", auth: { state: "authenticated", plan }, plan, kind: "managed", loginPending: false, loginState: "authenticated", deviceAuth: null });
  const signedOut = { authPresent: false, authHealth: "signed_out", auth: { state: "signed_out", plan: null }, kind: "managed", loginPending: false, loginState: "idle", deviceAuth: null, limits: null };
  const longLabel = "Спільний акаунт нічної зміни для довгих міграцій і перевірок релізів";
  if (set === "core") {
    return {
      codex: { active: "night-shift", accounts: [
        // Past most of its window and spending paid credits: the balance is a six-decimal reading.
        { id: "night-shift", label: "night-shift", ...signedIn("pro"), spendCredits: true, paidCredits: { balance: "48215.719750", checkedAt: iso(8 * 60) },
          limits: fresh({ weekly: week(3, 2 * DAY) }), resetCredits: { availableCount: 0, expiresAt: null } },
        // Idle, with room to spare.
        { id: "studio", label: "studio", ...signedIn("plus"), spendCredits: false, paidCredits: { balance: "0", checkedAt: iso(8 * 60) },
          limits: fresh({ weekly: week(62, 3 * DAY) }), resetCredits: { availableCount: 0, expiresAt: null } },
        // Spent, credits off, a balance it could use.
        { id: "reserve", label: "reserve", ...signedIn("pro"), spendCredits: false, paidCredits: { balance: "320.400000", checkedAt: iso(HOUR) },
          limits: fresh({ weekly: week(0, 5 * DAY) }), resetCredits: { availableCount: 0, expiresAt: null } },
        // A reset to use, two windows.
        { id: "team-seat", label: "team-seat", ...signedIn("team"), spendCredits: false, paidCredits: null,
          limits: fresh({ session: session(40, 3 * HOUR), weekly: week(8, 4 * DAY) }), resetCredits: { availableCount: 2, expiresAt: NOW + 17 * DAY } },
        { id: "old-laptop", label: "old-laptop", ...signedOut },
      ] },
      claude: { active: "opus-main", accounts: [
        { id: "opus-main", label: "opus-main", ...signedIn("max"),
          limits: fresh({ session: session(71, 2 * HOUR), weekly: week(44, 3 * DAY), tiers: [tier("opus", "Opus", 52, 3 * DAY), tier("fable", "Fable", 23, 3 * DAY)] }) },
        { id: "backup", label: "backup", ...signedIn("pro"), limits: fresh({ session: session(100, 5 * HOUR), weekly: week(96, 6 * DAY) }) },
        { id: "zen-go", label: "zen-go", ...signedIn("pro"), plan: null, auth: { state: "authenticated", plan: null }, limits: null,
          provider: { baseUrl: "https://opencode.ai/zen/go", model: "qwen3.8-max", smallFastModel: "qwen3.8-flash" } },
        { id: "guest", label: "guest", ...signedOut },
      ] },
    };
  }
  return {
    codex: { active: "long-name", accounts: [
      // The id differs from the label, so the status popover names it.
      { id: "long-name", label: longLabel, ...signedIn("pro"), spendCredits: true, paidCredits: { balance: "0.400000", checkedAt: iso(30 * HOUR) },
        limits: fresh({ session: session(0, 2 * HOUR), weekly: week(0, 6 * DAY) }), resetCredits: { availableCount: 1, expiresAt: NOW + 2 * DAY } },
      // The switch on with room left: the second arm of the credits rule.
      { id: "spending-early", label: "spending-early", ...signedIn("pro"), spendCredits: true, paidCredits: { balance: "1250.000000", checkedAt: iso(8 * 60) },
        limits: fresh({ weekly: week(42, 4 * DAY) }), resetCredits: { availableCount: 0, expiresAt: null } },
      { id: "stale-read", label: "stale-read", ...signedIn("pro"), authHealth: "unknown", auth: { state: "unknown", plan: "pro" }, spendCredits: false, paidCredits: null,
        limits: { state: "stale", session: null, weekly: { ...week(37, 2 * DAY), observedAt: NOW - 30 * HOUR }, checkedAt: iso(30 * HOUR) }, resetCredits: null },
      { id: "no-reading", label: "no-reading", ...signedIn("plus"), limits: null, resetCredits: null, spendCredits: false, paidCredits: null },
      { id: "dev-signing-in", label: "dev-signing-in", ...signedOut, loginPending: true, loginState: "pending", deviceAuth: { url: "https://auth.openai.com/codex/device", code: "QXWT-7KPL" } },
      { id: "last-known", label: "last-known", ...signedOut, limits: { state: "stale", session: null, weekly: { ...week(55, DAY), observedAt: NOW - 3 * DAY }, checkedAt: iso(3 * DAY) } },
    ] },
    claude: { active: "long-claude", accounts: [
      { id: "long-claude", label: longLabel, ...signedIn("max"), limits: fresh({ session: session(12, HOUR), weekly: week(9, DAY), tiers: [tier("fable", "Fable", 3, DAY)] }) },
      { id: "bad-provider", label: "bad-provider", ...signedOut, authHealth: "error", auth: { state: "error", plan: null },
        provider: { baseUrl: "https://example.invalid/v1", model: "model-a", smallFastModel: null } },
      { id: "browser-signing-in", label: "browser-signing-in", ...signedOut, loginPending: true, loginState: "pending",
        login: { operationId: "op-browser", phase: "awaiting_browser", loginUrl: "https://claude.ai/login", acceptsCode: true, deadlineAt: iso(-600), result: null } },
    ] },
  };
}

/** The reserve view of one account: its weekly reading and reset come from the account's own limits. */
function reserveView(account: Raw, frame: ReserveFrame) {
  const weekly = (account.limits as { weekly?: { usedPercent: number; resetsAt: number } | null } | null | undefined)?.weekly ?? null;
  return {
    shape: frame.shape, percent: frame.percent, daytime: frame.daytime ?? null, active: frame.active ?? true,
    usedPercent: weekly?.usedPercent ?? null, resetsAt: weekly?.resetsAt ?? null,
    pacePerDay: frame.shape === "pace" ? frame.pacePerDay ?? null : null, todaySpend: frame.shape === "pace" ? frame.todaySpend ?? null : null,
    blocks: frame.blocks === true, until: frame.untilInHours == null ? null : clock() + frame.untilInHours * HOUR,
  };
}

type Handler = (request: Request) => Response | Promise<Response>;
type Call = { method: string; path: string; body: unknown };

/** The routes one case serves, over a model it can reset and make refuse. */
export function accountRowRoutes() {
  const control = {
    set: "core" as RowSet,
    next: null as string | null,
    /** The project view of a state read inside a project; null reads outside one. */
    project: null as ProjectFrame | null,
    refuse: { spend: false, remove: false, save: false, reserve: false },
    /** Whether `GET /api/limits/history` answers with a week for every account that reports one; off, the read fails and a row draws nothing behind it. */
    history: false,
    /** Accounts whose history read fails even with `history` on: a row with a reading and no series. */
    noHistory: new Set<string>(["reserve"]),
    calls: [] as Call[],
    model: accountRowModel("core"),
    reset(set: RowSet, next: string | null = null, project: ProjectFrame | null = null, reserves: Partial<Record<RowEngine, Record<string, ReserveFrame>>> = {}, hidden = false) {
      control.set = set; control.next = next; control.model = accountRowModel(set, hidden);
      control.project = project ? structuredClone(project) : null;
      control.refuse = { spend: false, remove: false, save: false, reserve: false }; control.calls = [];
      for (const engine of ["claude", "codex"] as const) for (const [id, frame] of Object.entries(reserves[engine] ?? {})) {
        const account = control.model[engine].accounts.find((row) => row.id === id);
        // A state may set the weekly reading the reserve is judged against, so the bar and the hold agree.
        const weekly = (account?.limits as { weekly?: { usedPercent: number } | null } | null | undefined)?.weekly;
        if (weekly && frame.used !== undefined) weekly.usedPercent = frame.used;
        if (account) account.reserve = reserveView(account, frame);
      }
    },
  };
  const find = (engine: RowEngine, id: unknown) => control.model[engine].accounts.find((account) => account.id === id);
  const record = async (request: Request, engine: RowEngine | null, suffix: string): Promise<Record<string, unknown> | null> => {
    const body = request.method === "GET" ? null : await request.json().catch(() => null) as Record<string, unknown> | null;
    if (request.method !== "GET") control.calls.push({ method: request.method, path: `${engine ? `/api/accounts/${engine}` : "/api/accounts"}${suffix}`, body });
    return body;
  };
  const checkedNow = () => new Date().toISOString();
  const routes: Record<string, Handler> = {
    "/api/accounts": () => Response.json(control.model),
    "/api/transfer/accounts": () => Response.json({ ok: true, result: [] }),
    /* The week behind each row: the account's own weekly reading, walked back from 100 % at the window's start to what is left now. */
    "/api/limits/history": (request) => {
      const url = new URL(request.url);
      const engine: RowEngine = url.searchParams.get("engine") === "codex" ? "codex" : "claude";
      const id = url.searchParams.get("account") ?? "";
      const weekly = (find(engine, id)?.limits as { weekly?: { usedPercent: number; resetsAt: number } | null } | null | undefined)?.weekly;
      if (!control.history || control.noHistory.has(id) || !weekly) return new Response("{}", { status: 500 });
      const now = clock();
      const windowStart = weekly.resetsAt - 7 * DAY;
      const left = 100 - weekly.usedPercent;
      const samples = Array.from({ length: 24 }, (_, i) => ({ t: Math.round(windowStart + ((now - windowStart) * i) / 23), remaining: 100 - ((100 - left) * i) / 23 }));
      const week = { windowStart, resetsAt: weekly.resetsAt, windowSeconds: 7 * DAY, samples };
      const series = { session: { windowStart: null, resetsAt: null, windowSeconds: 5 * HOUR, samples: [] }, weekly: week };
      return Response.json({
        claude: engine === "claude" ? series : null, codex: engine === "codex" ? series : null,
        claudeAccountId: engine === "claude" ? id : null, codexAccountId: engine === "codex" ? id : null, historySince: null,
      });
    },
    "/api/account-project-bindings": async (request) => {
      const project = control.project;
      if (request.method === "POST") {
        const body = await record(request, null, "/save") as { engine?: RowEngine; accountId?: string; role?: string; ceiling?: number | null } | null;
        if (control.refuse.save || !project || !body?.engine || !body.accountId) return Response.json({ error: "STORE_ERROR", message: "the binding could not be written" }, { status: 500 });
        const every = control.model[body.engine].accounts.map((account) => account.id);
        if (body.role !== undefined) {
          const pool = new Set(project.allowed ?? every);
          if (body.role === "off") pool.delete(body.accountId); else pool.add(body.accountId);
          project.allowed = [...pool];
          project.fallback = (project.fallback ?? []).filter((id) => id !== body.accountId);
          if (body.role === "fallback") project.fallback.push(body.accountId);
        }
        if (body.ceiling !== undefined) {
          project.stored = { ...project.stored };
          if (body.ceiling === null) delete project.stored[body.accountId]; else project.stored[body.accountId] = body.ceiling;
        }
        return Response.json({ ok: true });
      }
      if (!project) {
        return Response.json({ engines: { claude: { nextChosenAccountId: control.next }, codex: { nextChosenAccountId: control.next } } });
      }
      const engines = Object.fromEntries((["claude", "codex"] as const).map((engine) => {
        const every = control.model[engine].accounts.map((account) => account.id);
        const allowed = project.allowed ? every.filter((id) => project.allowed!.includes(id)) : every;
        const ceilings = Object.fromEntries(allowed.map((id) => [id, project.stored?.[id] ?? 95]));
        return [engine, {
          engine, restricted: project.allowed !== undefined, allowed: allowed.map((accountId) => ({ accountId, label: accountId })), carrying: [], outsidePool: [],
          nextChosenAccountId: project.next ?? control.next, ceilings,
          overCeiling: (project.over ?? []).filter((item) => allowed.includes(item.accountId)).map(({ resetsInHours, ...item }) => ({ ...item, resetsAt: resetsInHours === null ? null : clock() + resetsInHours * HOUR })),
          ceilingsIgnored: project.ignored === true,
        }];
      }));
      const bindings = (["claude", "codex"] as const).flatMap((engine) => (control.model[engine].accounts.map((account) => account.id))
        .filter((id) => project.allowed === undefined || project.allowed.includes(id))
        .map((accountId) => ({ engine, accountId, project: "atlas", fallback: project.fallback?.includes(accountId) === true,
          ...(project.stored?.[accountId] !== undefined ? { ceiling: project.stored[accountId] } : {}) })));
      return Response.json({ project: "atlas", engines, bindings });
    },
    /* The operator's one reserve write; the row reads the panel again after it. */
    "/api/accounts/reserve": async (request) => {
      const body = await record(request, null, "/reserve") as { engine?: RowEngine; accountId?: string; reserve?: ReserveFrame | null } | null;
      if (control.refuse.reserve || !body?.engine || !body.accountId) return Response.json({ error: "the reserve could not be written" }, { status: 503 });
      const account = find(body.engine, body.accountId)!;
      if (body.reserve) account.reserve = reserveView(account, body.reserve); else delete account.reserve;
      return Response.json({ ok: true });
    },
    /* Hide and Show: the row moves between the list and the inactive group. */
    "/api/accounts/inactive": async (request) => {
      const body = await record(request, null, "/inactive");
      const engine: RowEngine = body?.engine === "codex" ? "codex" : "claude";
      const side = control.model[engine];
      const from = body?.inactive ? side.accounts : side.inactive ?? [];
      const index = from.findIndex((row) => row.id === body?.accountId);
      if (index < 0) return Response.json({ code: "unknown_account" }, { status: 404 });
      const [row] = from.splice(index, 1);
      if (body?.inactive) side.inactive = [...side.inactive ?? [], row!];
      else side.accounts.push(row!);
      return Response.json({ engine, accountId: row!.id, inactive: body?.inactive === true });
    },
    "/api/accounts/codex/spend-credits": async (request) => {
      const body = await record(request, "codex", "/spend-credits");
      if (control.refuse.spend) return Response.json({ error: "refused" }, { status: 503 });
      const account = find("codex", body?.accountId)!;
      account.spendCredits = body?.spendCredits;
      return Response.json({ accountId: account.id, spendCredits: account.spendCredits });
    },
    "/api/accounts/codex/reset-credits": async (request) => {
      const body = await record(request, "codex", "/reset-credits");
      const account = find("codex", body?.id)!;
      const resets = account.resetCredits as { availableCount: number; expiresAt: number | null };
      account.resetCredits = { ...resets, availableCount: resets.availableCount - 1 };
      return Response.json({ account });
    },
  };
  for (const engine of ["claude", "codex"] as const) {
    routes[`/api/accounts/${engine}/active`] = async (request) => {
      const body = await record(request, engine, "/active");
      control.model[engine].active = String(body?.id);
      return Response.json({ ok: true });
    };
    routes[`/api/accounts/${engine}/limits`] = async (request) => {
      const body = await record(request, engine, "/limits");
      const account = find(engine, body?.id)!;
      account.limits = { ...(account.limits as object), checkedAt: checkedNow() };
      return Response.json({ account });
    };
    routes[`/api/accounts/${engine}/terminal`] = async (request) => {
      const body = await record(request, engine, "/terminal");
      return Response.json({ command: `delegatus agent --account ${String(body?.id)}` });
    };
    routes[`/api/accounts/${engine}`] = async (request) => {
      const body = await record(request, engine, "");
      if (request.method === "DELETE") {
        if (control.refuse.remove) {
          return Response.json({ code: "account_removal_blocked", blockers: ["live_sessions"], sessions: [{ conversationId: "c-1", path: null, title: "Міграція бази" }], sessionCount: 3 }, { status: 409 });
        }
        const accounts = control.model[engine].accounts;
        accounts.splice(accounts.findIndex((row) => row.id === body?.id), 1);
        return Response.json({ moved: { files: 12, bytes: 40_960 } });
      }
      if (request.method === "POST" && body?.action === "retry") {
        const account = find(engine, body.id)!;
        if (engine === "claude") {
          const login = { operationId: `op-${String(account.id)}`, phase: "awaiting_browser", loginUrl: "https://claude.ai/login", acceptsCode: true, deadlineAt: new Date(Date.now() + 600_000).toISOString(), result: null };
          Object.assign(account, { login, loginPending: true, loginState: "pending" });
          return Response.json({ account: { id: account.id }, login }, { status: 202 });
        }
        const deviceAuth = { url: "https://auth.openai.com/codex/device", code: "QXWT-7KPL" };
        Object.assign(account, { deviceAuth, loginPending: true, loginState: "pending" });
        return Response.json({ deviceAuth });
      }
      if (request.method === "POST" && body?.action === "cancel") {
        Object.assign(find(engine, body.id)!, { deviceAuth: null, loginPending: false, loginState: "idle" });
        return Response.json({ ok: true });
      }
      return Response.json({});
    };
  }
  routes["/api/accounts/claude/login/op-browser"] = async (request) => {
    await record(request, "claude", "/login/op-browser");
    Object.assign(find("claude", "browser-signing-in")!, { login: null, loginPending: false, loginState: "idle" });
    return Response.json({ ok: true });
  };
  return { routes, control };
}

/* ---------- what a state does, and the element that defines it ---------- */

export type RowSurface = "dialog" | "phone";
export type RowState = {
  id: string;
  set: RowSet;
  engine: RowEngine;
  /** The project's next pick the scene marks, for the next-for-unpinned note. */
  next?: string;
  /** The model carries accounts the operator hid, at the bottom of each engine's list. */
  hidden?: boolean;
  /** Reads inside a project: the scene gets this project's roles, ceilings and over-ceiling readings. */
  project?: ProjectFrame;
  /** The operator's reserve on accounts of the state's engine. */
  reserve?: Record<string, ReserveFrame>;
  refuse?: Partial<{ spend: boolean; remove: boolean; save: boolean; reserve: boolean }>;
  /** The frame holds a height change half way, so it is not waited out. */
  inMotion?: boolean;
  /** Drives the page into the state and returns the selector of the element that defines it. */
  run: (page: Page, surface: RowSurface, locale: "en" | "uk", control: ReturnType<typeof accountRowRoutes>["control"]) => Promise<string>;
};

/** Where the Codex rows are: the dialog shows one engine, the phone's screen both. */
const codexScope = (surface: RowSurface) => (surface === "phone" ? '[data-mobile2-accounts-engine="codex"]' : "body");
const rowOf = (id: string) => `[data-account-row="${id}"]`;
const toggleOf = (id: string) => `${rowOf(id)} [data-account-toggle]`;
async function openRow(page: Page, id: string) {
  await page.locator(toggleOf(id)).click();
  await settle(page);
}
/** The height change of an opening or a closing has run out. */
async function settle(page: Page) {
  // A spinner runs forever by design; the height changes are the transitions.
  await page.waitForFunction(() => document.querySelectorAll('[data-account-opening="closing"]').length === 0
    && document.getAnimations().every((animation) => !("transitionProperty" in animation) || animation.playState !== "running"), undefined, { timeout: 5_000 });
}
async function pressTool(page: Page, id: string, tool: string) {
  await openRow(page, id);
  await page.locator(`${rowOf(id)} ${tool}`).click();
}

/** States that only open, close or read: they send nothing. */
const LONG_PACE: ReserveFrame = { shape: "pace", percent: 15, daytime: { start: 8, end: 23 }, pacePerDay: 6.2, todaySpend: 9.8, blocks: true, untilInHours: 6 };

const QUIET_STATES = new Set(["hide-action", "inactive-collapsed", "inactive-open", "inactive-open-codex", "rest", "opened", "details", "details-reset", "free", "claude-row", "status", "status-opened", "status-opened-no-data", "long-id", "next-for-unpinned", "open-no-data", "open-stale-read", "reset-confirm", "reset-confirm-long", "one-closes-as-another-opens", "long-names-codex", "long-names-claude", "provider-error", "signing-in-codex", "signing-in-claude", "project-lines", "ceiling-set", "no-ceiling", "over-ceiling-fresh", "over-ceiling-stale", "all-over", "role-off", "last-allowed", "reserve-night", "reserve-blocks", "reserve-pace", "reserve-pace-long", "reserve-pace-long-status", "reserve-controls", "reserve-claude", "reserve-under-ceiling", "reserve-at-ceiling", "reserve-at-pace", "reserve-over-open"]);

export const ROW_STATES: RowState[] = [
  { id: "rest", set: "core", engine: "codex", run: async () => `${rowOf("night-shift")} [data-account-default-mark]` },
  { id: "opened", set: "core", engine: "codex", run: async (page) => { await openRow(page, "reserve"); return `[data-account-make-default="reserve"]`; } },
  { id: "details", set: "core", engine: "codex", run: async (page) => { await openRow(page, "night-shift"); return `${rowOf("night-shift")} [data-account-refresh-limits]`; } },
  { id: "details-reset", set: "core", engine: "codex", run: async (page) => { await openRow(page, "team-seat"); return `${rowOf("team-seat")} [data-account-use-reset]`; } },
  { id: "free", set: "core", engine: "codex", run: async (page) => { await openRow(page, "studio"); return `[data-account-make-default="studio"]`; } },
  { id: "claude-row", set: "core", engine: "claude", run: async () => `${rowOf("opus-main")} [data-limit-row="tier:opus"]` },
  { id: "credits-early", set: "edge", engine: "codex", run: async () => `[data-account-spend-credits="spending-early"]` },
  { id: "credit-save-failed", set: "core", engine: "codex", refuse: { spend: true }, run: async (page) => {
    await page.locator(`[data-account-spend-credits="night-shift"] [role="switch"]`).click();
    await page.locator(`[data-account-spend-credits="night-shift"] [role="alert"]`).waitFor();
    return `[data-account-spend-credits="night-shift"] [role="alert"]`;
  } },
  { id: "status", set: "core", engine: "codex", run: async (page) => { await page.locator(`${rowOf("studio")} [data-account-status]`).click(); await settlePopover(page); return `[data-account-status-popover="studio"]`; } },
  // The status over an opened row: its Make default line is hidden whole or stays whole, never half under the popover.
  { id: "status-opened", set: "core", engine: "codex", run: async (page) => { await openRow(page, "studio"); await page.locator(`${rowOf("studio")} [data-account-status]`).click(); await settlePopover(page); return `[data-account-status-popover="studio"]`; } },
  { id: "status-opened-no-data", set: "edge", engine: "codex", run: async (page) => { await openRow(page, "no-reading"); await page.locator(`${rowOf("no-reading")} [data-account-status]`).click(); await settlePopover(page); return `[data-account-status-popover="no-reading"]`; } },
  { id: "signed-out", set: "core", engine: "codex", run: async () => `[data-account-signin-start="old-laptop"]` },
  { id: "long-id", set: "edge", engine: "codex", run: async (page) => { await page.locator(`${rowOf("long-name")} [data-account-status]`).click(); await settlePopover(page); return `[data-account-status-popover="long-name"] [data-account-id]`; } },
  { id: "next-for-unpinned", set: "core", engine: "codex", next: "studio", run: async (page) => { await page.locator(`${rowOf("studio")} [data-account-status]`).click(); await settlePopover(page); return `[data-account-status-popover="studio"]`; } },
  { id: "open-no-data", set: "edge", engine: "codex", run: async (page) => { await openRow(page, "no-reading"); return `${rowOf("no-reading")} [data-account-refresh-limits]`; } },
  { id: "open-stale-read", set: "edge", engine: "codex", run: async (page) => { await openRow(page, "stale-read"); return `${rowOf("stale-read")} [data-account-reset-credits]`; } },
  { id: "signing-in-codex", set: "edge", engine: "codex", run: async () => `[data-account-signin="dev-signing-in"]` },
  { id: "signing-in-claude", set: "edge", engine: "claude", run: async () => `${rowOf("browser-signing-in")} [role="group"]` },
  { id: "delete-confirm", set: "core", engine: "codex", run: async (page) => { await pressTool(page, "studio", "[data-account-remove]"); return `[data-account-remove-armed="studio"]`; } },
  { id: "delete-refused", set: "core", engine: "codex", refuse: { remove: true }, run: async (page) => {
    await pressTool(page, "studio", "[data-account-remove]");
    await page.locator(`[data-account-remove-confirm="studio"]`).click();
    await page.locator(`[data-account-refusal="studio"]`).waitFor();
    return `[data-account-refusal="studio"]`;
  } },
  // A press on Use one reset only arms the confirmation: nothing is sent until its confirm.
  { id: "reset-confirm", set: "core", engine: "codex", run: async (page) => { await page.locator(`${rowOf("team-seat")} [data-account-use-reset]`).click(); return `[data-account-reset-armed="team-seat"]`; } },
  { id: "reset-confirm-long", set: "edge", engine: "codex", run: async (page) => { await page.locator(`${rowOf("long-name")} [data-account-use-reset]`).click(); return `[data-account-reset-armed="long-name"]`; } },
  { id: "provider-edit", set: "core", engine: "claude", run: async (page) => { await pressTool(page, "zen-go", "[data-account-provider-edit]"); return `[data-claude-provider-editor="zen-go"] input`; } },
  { id: "after-default", set: "core", engine: "codex", run: async (page, surface) => {
    await openRow(page, "studio");
    await page.locator(`[data-account-make-default="studio"]`).click();
    await page.waitForFunction((scope) => document.querySelector(`${scope} [data-account-row]`)?.getAttribute("data-account-row") === "studio", codexScope(surface));
    await settle(page);
    return `${rowOf("studio")} [data-account-default-mark]`;
  } },
  { id: "long-names-codex", set: "edge", engine: "codex", run: async () => `${rowOf("long-name")} [data-account-name]` },
  { id: "long-names-claude", set: "edge", engine: "claude", run: async () => `${rowOf("long-claude")} [data-account-name]` },
  { id: "provider-error", set: "edge", engine: "claude", run: async (page) => { await openRow(page, "bad-provider"); return `${rowOf("bad-provider")} [data-account-provider-edit]`; } },
  // The operator's Hide on an open row that is not the default, and the hidden accounts collapsed, then open, at the bottom.
  { id: "hide-action", set: "core", engine: "claude", hidden: true, run: async (page) => { await openRow(page, "backup"); return `[data-account-hide="backup"]`; } },
  { id: "inactive-collapsed", set: "core", engine: "claude", hidden: true, run: async () => `[data-accounts-inactive-toggle="claude"]` },
  { id: "inactive-open", set: "core", engine: "claude", hidden: true, run: async (page) => {
    await page.locator(`[data-accounts-inactive-toggle="claude"]`).click();
    return `[data-account-inactive="lapsed"]`;
  } },
  { id: "inactive-open-codex", set: "core", engine: "codex", hidden: true, run: async (page) => {
    await page.locator(`[data-accounts-inactive-toggle="codex"]`).click();
    return `[data-account-inactive="expired-seat"]`;
  } },
  { id: "after-hide", set: "core", engine: "claude", hidden: true, run: async (page) => {
    await pressTool(page, "backup", "[data-account-hide]");
    await page.waitForFunction(() => document.querySelector(`[data-account-toggle="backup"]`) === null);
    return `[data-accounts-inactive-toggle="claude"]`;
  } },
  { id: "one-closes-as-another-opens", set: "core", engine: "codex", inMotion: true, run: async (page) => {
    await openRow(page, "studio");
    await page.locator(toggleOf("team-seat")).click();
    // Half way through the height change: the first row closing, the second opening.
    await page.evaluate(() => { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 90; } });
    return `${rowOf("team-seat")} [data-account-opening]`;
  } },
  /* The project's own lines in an open row: its role and its weekly ceiling (the shared select, 3 and 6 choices). */
  { id: "project-lines", set: "core", engine: "codex", project: {}, run: async (page) => {
    await openRow(page, "studio");
    const counts = await page.evaluate((id) => [`[data-project-account-role="${id}"]`, `[data-project-account-ceiling="${id}"]`].map((selector) => document.querySelector(selector)?.querySelectorAll("option").length ?? 0), "studio");
    if (counts[0] !== 3 || counts[1] !== 6) throw new Error(`project-lines: expected 3 role and 6 ceiling choices, saw ${counts.join(" and ")}`);
    return `${rowOf("studio")} [data-project-account-lines]`;
  } },
  { id: "ceiling-set", set: "core", engine: "codex", project: { stored: { studio: 90 } }, run: async (page) => { await openRow(page, "studio"); return `${rowOf("studio")} [data-project-account-lines]`; } },
  { id: "no-ceiling", set: "core", engine: "codex", project: { stored: { studio: 100 } }, run: async (page) => { await openRow(page, "studio"); return `${rowOf("studio")} [data-project-account-lines]`; } },
  // The default ceiling reached by a fresh reading: the note on the row and the same words in the status popover.
  { id: "over-ceiling-fresh", set: "core", engine: "codex", project: { over: [{ accountId: "night-shift", window: "weekly", usedPercent: 97, ceiling: 95, resetsInHours: 48 }] }, run: async (page) => {
    await page.locator(`${rowOf("night-shift")} [data-account-status]`).click();
    await settlePopover(page);
    return `${rowOf("night-shift")} [data-account-note="ceiling"]`;
  } },
  // A reading from days ago at the ceiling: its «last known values» note and the ceiling note stand apart, both whole.
  { id: "over-ceiling-stale", set: "edge", engine: "codex", project: { over: [{ accountId: "stale-read", window: "weekly", usedPercent: 96, ceiling: 95, resetsInHours: 40 }] }, run: async () => `${rowOf("stale-read")} [data-account-note="ceiling"]` },
  // Every allowed account is over: the next row says the least used one was taken.
  { id: "all-over", set: "core", engine: "codex", next: "studio", project: { ignored: true, over: ["night-shift", "studio", "reserve", "team-seat"].map((accountId) => ({ accountId, window: "weekly", usedPercent: 97, ceiling: 95, resetsInHours: 72 })) }, run: async (page) => {
    await page.locator(`${rowOf("studio")} [data-account-status]`).click();
    await settlePopover(page);
    return `[data-account-status-popover="studio"]`;
  } },
  { id: "role-off", set: "core", engine: "codex", project: { allowed: ["night-shift", "studio", "team-seat"] }, run: async (page) => {
    await openRow(page, "reserve");
    if (!(await page.locator(`[data-project-account-ceiling="reserve"]`).isDisabled())) throw new Error("role-off: the ceiling stays editable on «Не брати»");
    return `${rowOf("reserve")} [data-project-account-lines]`;
  } },
  { id: "last-allowed", set: "core", engine: "codex", project: { allowed: ["studio"] }, run: async (page) => {
    await openRow(page, "studio");
    return `${rowOf("studio")} [data-project-account-last]`;
  } },
  { id: "save-failed", set: "core", engine: "codex", project: {}, refuse: { save: true }, run: async (page) => {
    await openRow(page, "studio");
    await page.locator(`[data-project-account-ceiling="studio"]`).selectOption("90");
    await page.locator(`${rowOf("studio")} [data-project-account-failed]`).waitFor();
    return `${rowOf("studio")} [data-project-account-failed]`;
  } },
  /* The operator's reserve (docs/design/account-reserve.md): the line under the limits, the dot's popover while it
     holds, the two selects in an open row, and a refused save. */
  // A night ceiling during the day: the reserve is set and open by day, its dot quiet.
  { id: "reserve-night", set: "core", engine: "codex", reserve: { studio: { shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 }, active: false } },
    run: async (page) => { await expectReserve(page, "studio", false); return `[data-account-reserve="studio"]`; } },
  // A ceiling that holds new work now: the row's status dot turns amber and its popover says the hold on its own line, no pill.
  { id: "reserve-blocks", set: "core", engine: "codex", reserve: { "night-shift": { shape: "ceiling", percent: 85, blocks: true, untilInHours: 48 } }, run: async (page) => {
    await expectReserve(page, "night-shift", true);
    await page.locator(`${rowOf("night-shift")} [data-account-status]`).click();
    await settlePopover(page);
    return `[data-account-status-popover="night-shift"]`;
  } },
  // A daily pace with room left today: the pace and today's spend on the line.
  { id: "reserve-pace", set: "core", engine: "codex", reserve: { studio: { shape: "pace", percent: 5, pacePerDay: 8.1, todaySpend: 3.4 } },
    run: async (page) => { await expectReserve(page, "studio", false); return `[data-account-reserve="studio"]`; } },
  // The long Ukrainian name past its pace at night: the longest line the row carries.
  { id: "reserve-pace-long", set: "edge", engine: "codex", reserve: { "long-name": LONG_PACE },
    run: async (page) => { await expectReserve(page, "long-name", true); return `[data-account-reserve="long-name"]`; } },
  // Its popover with the same words; the line it lies over is hidden whole.
  { id: "reserve-pace-long-status", set: "edge", engine: "codex", reserve: { "long-name": LONG_PACE }, run: async (page) => {
    await expectReserve(page, "long-name", true);
    await page.locator(`${rowOf("long-name")} [data-account-status]`).click();
    await settlePopover(page);
    return `[data-account-status-popover="long-name"]`;
  } },
  // The open row's controls on the panel's own select: eight presets and none, three daytime windows and always, and the running-turns line.
  { id: "reserve-controls", set: "core", engine: "codex", reserve: { studio: { shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 }, active: false } }, run: async (page) => {
    await openRow(page, "studio");
    await expectReserveChoices(page, "studio");
    return `[data-account-reserve-controls="studio"]`;
  } },
  { id: "reserve-claude", set: "core", engine: "claude", reserve: { "opus-main": { shape: "pace", percent: 5, pacePerDay: 11.2, todaySpend: 2 } }, run: async (page) => {
    await openRow(page, "opus-main");
    await expectReserveChoices(page, "opus-main");
    return `[data-account-reserve-controls="opus-main"]`;
  } },
  // Under its ceiling: one quiet line, the dot keeps its sign-in colour.
  { id: "reserve-under-ceiling", set: "core", engine: "codex", reserve: { studio: { shape: "ceiling", percent: 85 } },
    run: async (page) => { await expectReserve(page, "studio", false); return `[data-account-reserve="studio"]`; } },
  // Exactly at its ceiling: the reserve holds, the dot is amber and the popover names the hold.
  { id: "reserve-at-ceiling", set: "core", engine: "codex", reserve: { studio: { shape: "ceiling", percent: 85, used: 85, blocks: true, untilInHours: 72 } }, run: async (page) => {
    await expectReserve(page, "studio", true);
    await page.locator(`${rowOf("studio")} [data-account-status]`).click();
    await settlePopover(page);
    return `[data-account-status-popover="studio"]`;
  } },
  // Today's spend exactly at the pace: room is gone only past it, so nothing holds yet.
  { id: "reserve-at-pace", set: "core", engine: "codex", reserve: { studio: { shape: "pace", percent: 5, pacePerDay: 8.1, todaySpend: 8.1 } },
    run: async (page) => { await expectReserve(page, "studio", false); return `[data-account-reserve="studio"]`; } },
  // An open row whose reserve holds, with credits on: the credits note stays under its switch, the selects say the setting once.
  { id: "reserve-over-open", set: "core", engine: "codex", reserve: { "night-shift": { shape: "ceiling", percent: 85, blocks: true, untilInHours: 48 } }, run: async (page) => {
    await openRow(page, "night-shift");
    return `[data-account-reserve-controls="night-shift"]`;
  } },
  { id: "reserve-save-failed", set: "core", engine: "codex", refuse: { reserve: true }, run: async (page) => {
    await openRow(page, "studio");
    await page.locator(`[data-account-reserve-select="studio"]`).selectOption("ceiling:85");
    await page.locator(`${rowOf("studio")} [data-account-reserve-failed]`).waitFor();
    return `${rowOf("studio")} [data-account-reserve-failed]`;
  } },
];

/** The reserve line is drawn, and the row's status dot is amber exactly while the reserve holds new work. */
async function expectReserve(page: Page, id: string, blocks: boolean) {
  const line = page.locator(`[data-account-reserve="${id}"]`);
  await line.waitFor();
  if ((await line.getAttribute("data-account-reserve-blocks") === "true") !== blocks) throw new Error(`reserve ${id}: the line says blocks=${!blocks}, the state ${blocks}`);
  const tone = await page.locator(`${rowOf(id)} [data-account-status]`).getAttribute("data-account-status-tone");
  if ((tone === "warning") !== blocks) throw new Error(`reserve ${id}: the status dot is ${tone} while the reserve ${blocks ? "holds" : "does not hold"}`);
}

/** The open row offers the reserve presets and the daytime windows on the panel's select. */
async function expectReserveChoices(page: Page, id: string) {
  const counts = await page.evaluate((account) => [`[data-account-reserve-select="${account}"]`, `[data-account-reserve-daytime="${account}"]`]
    .map((selector) => document.querySelector(selector)?.querySelectorAll("option").length ?? 0), id);
  if (counts[0] !== 9 || counts[1] !== 4) throw new Error(`reserve ${id}: expected 9 reserve and 4 daytime choices, saw ${counts.join(" and ")}`);
  if (!(await page.locator(`${rowOf(id)} [data-account-reserve-scope]`).isVisible())) throw new Error(`reserve ${id}: the running-turns line is not shown`);
}

async function settlePopover(page: Page) {
  // The popover places itself in its own layout effect and then hides what it lies over.
  await page.waitForFunction(() => document.querySelector("[data-account-status-popover]") !== null);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
}

/* ---------- what a frame is held to ---------- */

type Reading = { failures: string[]; facts: Record<string, unknown> };

/** Runs in the page: text, overlap, targets, contrast and the row facts. */
function measure(args: { target: string; phone: boolean; viewport: { width: number; height: number } }): Reading {
  const failures: string[] = [];
  const facts: Record<string, unknown> = {};
  const visible = (element: Element | null): boolean => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.visibility === "hidden" || style.display === "none") return false;
      if (node.hasAttribute("inert") && node.closest("[data-account-opening]")?.getAttribute("data-account-opening") !== "closing") return false;
    }
    return true;
  };
  const clip = (element: Element): DOMRect | null => {
    for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") return node.getBoundingClientRect();
    }
    return null;
  };
  /* What of a line is painted: its box cut by every clipping ancestor (a scrolled list, a row part way through opening). */
  const painted = (rect: DOMRect, owner: Element): { left: number; top: number; right: number; bottom: number } | null => {
    let box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    for (let node: Element | null = owner; node && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const edge = node.getBoundingClientRect();
      box = { left: Math.max(box.left, edge.left), top: Math.max(box.top, edge.top), right: Math.min(box.right, edge.right), bottom: Math.min(box.bottom, edge.bottom) };
    }
    return box.right - box.left > 0.5 && box.bottom - box.top > 0.5 ? box : null;
  };
  // Text: every line of every visible text node stays inside the viewport and the surface it lies in.
  const lines: { rect: { left: number; top: number; right: number; bottom: number }; owner: Element; text: string }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const owner = node.parentElement!;
    if (!node.textContent?.trim() || owner.closest("script, style, .sr-only") || !visible(owner)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const shown = painted(rect, owner);
      if (shown) lines.push({ rect: shown, owner, text: (node.textContent ?? "").trim().slice(0, 40) });
      if (rect.left < -0.5 || rect.right > args.viewport.width + 0.5) failures.push(`text leaves the viewport: «${(node.textContent ?? "").trim().slice(0, 30)}» ${Math.round(rect.left)}..${Math.round(rect.right)}`);
      const box = clip(owner);
      if (box && (rect.left < box.left - 0.5 || rect.right > box.right + 0.5)) failures.push(`text cut by its surface: «${(node.textContent ?? "").trim().slice(0, 30)}»`);
    }
  }
  // Overlap: lines of different owners never lie on each other.
  for (let i = 0; i < lines.length; i += 1) for (let j = i + 1; j < lines.length; j += 1) {
    const a = lines[i]!, b = lines[j]!;
    if (a.owner === b.owner || a.owner.contains(b.owner) || b.owner.contains(a.owner)) continue;
    const w = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
    const h = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
    if (w > 1.5 && h > 2) failures.push(`text overlaps: «${a.text}» and «${b.text}»`);
  }
  // Targets: every control the frame shows keeps the floor and stays in the viewport.
  const floor = args.phone ? 43.5 : 23.5;
  for (const control of document.querySelectorAll<HTMLElement>("button, a[href], [role='switch'], input")) {
    if (!visible(control) || control.closest(".sr-only")) continue;
    const rect = control.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (rect.left < -0.5 || rect.right > args.viewport.width + 0.5) failures.push(`control leaves the viewport: ${control.tagName} ${control.getAttribute("data-account-toggle") ?? control.textContent?.slice(0, 20)}`);
    // The dialog's own footer (add, clean-up) is not the row.
    if (!control.closest("[data-account-row]")) continue;
    if (control.tagName === "A" && control.closest("[data-account-refusal]") === null && !control.closest("[data-account-signin]")) continue;
    if (rect.height < floor) failures.push(`target under ${floor}px high: ${control.textContent?.trim().slice(0, 24) || control.getAttribute("aria-label")} (${Math.round(rect.height)})`);
    if (args.phone && rect.width < floor) failures.push(`target under ${floor}px wide: ${control.textContent?.trim().slice(0, 24) || control.getAttribute("aria-label")} (${Math.round(rect.width)})`);
  }
  // A placeholder of an empty field shows whole: one line fits its field's width, a textarea has the lines it needs.
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[placeholder], textarea[placeholder]")) {
    if (!visible(field) || field.value !== "") continue;
    const style = getComputedStyle(field);
    const inner = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const mirror = document.createElement("div");
    mirror.textContent = field.placeholder;
    mirror.style.cssText = `position:absolute;visibility:hidden;font:${style.font};letter-spacing:${style.letterSpacing};white-space:${field.tagName === "TEXTAREA" ? "pre-wrap" : "nowrap"};overflow-wrap:break-word;width:${field.tagName === "TEXTAREA" ? `${inner}px` : "auto"}`;
    document.body.append(mirror);
    const need = mirror.getBoundingClientRect();
    mirror.remove();
    const label = field.placeholder.slice(0, 30);
    if (field.tagName === "INPUT" && need.width > inner + 0.5) failures.push(`placeholder cut at the field's edge: «${label}» needs ${Math.round(need.width)} of ${Math.round(inner)}`);
    if (field.tagName === "TEXTAREA" && need.height > field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) + 0.5) failures.push(`placeholder cut by the field's bottom: «${label}» needs ${Math.round(need.height)} of ${Math.round(field.clientHeight)}`);
  }
  // A refusal's "and N more" follows its last link directly, and Close comes after the list.
  for (const refusal of document.querySelectorAll("[data-account-refusal]")) {
    const more = refusal.querySelector("[data-account-refusal-more]");
    const links = refusal.querySelectorAll("[data-account-refusal-session]");
    if (more && links.length && links[links.length - 1]!.nextElementSibling !== more) failures.push("a refusal's «and N more» does not follow its last link");
    const close = refusal.querySelector("[data-account-refusal-close]");
    if (more && close && !(more.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING)) failures.push("a refusal's Close sits before the end of its list");
  }
  // The two sign-in Cancel controls look alike: no border and no fill on either.
  for (const cancel of document.querySelectorAll<HTMLElement>("[data-account-row] [data-account-signin-cancel], [data-account-row] [role='group'] button")) {
    if (!visible(cancel) || !/^(cancel|скасувати)$/i.test((cancel.textContent ?? "").trim())) continue;
    const style = getComputedStyle(cancel);
    if (parseFloat(style.borderTopWidth) > 0 || style.backgroundColor !== "rgba(0, 0, 0, 0)") failures.push(`a sign-in Cancel is drawn as a button: border ${style.borderTopWidth}, fill ${style.backgroundColor}`);
  }
  // Contrast of the row's text against what lies behind it.
  const parse = (value: string): [number, number, number, number] | null => {
    const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
    if (rgb) { const parts = rgb[1]!.split(/[,\s/]+/).filter(Boolean).map(Number); return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1]; }
    const srgb = /^color\(srgb ([^)]+)\)$/.exec(value);
    if (srgb) { const parts = srgb[1]!.split(/[\s/]+/).filter(Boolean).map(Number); return [parts[0]! * 255, parts[1]! * 255, parts[2]! * 255, parts[3] ?? 1]; }
    return null;
  };
  const behind = (element: Element): [number, number, number] => {
    let base: [number, number, number] = [255, 255, 255];
    const stack: [number, number, number, number][] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const colour = parse(getComputedStyle(node).backgroundColor);
      if (colour && colour[3] > 0) { stack.push(colour); if (colour[3] >= 1) break; }
    }
    for (const [r, g, b, a] of stack.reverse()) base = [base[0] * (1 - a) + r * a, base[1] * (1 - a) + g * a, base[2] * (1 - a) + b * a];
    return base;
  };
  const luminance = ([r, g, b]: [number, number, number]) => {
    const lin = (c: number) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  let worst = 21;
  for (const line of lines) {
    if (!line.owner.closest("[data-account-row], [data-account-status-popover], [data-accounts-caption], [role='tooltip']")) continue;
    const ink = parse(getComputedStyle(line.owner).color);
    if (!ink) continue;
    const back = behind(line.owner);
    const fore: [number, number, number] = [back[0] * (1 - ink[3]) + ink[0] * ink[3], back[1] * (1 - ink[3]) + ink[1] * ink[3], back[2] * (1 - ink[3]) + ink[2] * ink[3]];
    const [hi, lo] = [Math.max(luminance(fore), luminance(back)), Math.min(luminance(fore), luminance(back))];
    const ratio = (hi + 0.05) / (lo + 0.05);
    const dim = Number(getComputedStyle(line.owner.closest("[data-limit-row]") ?? line.owner).opacity);
    if (dim < 1) continue;
    worst = Math.min(worst, ratio);
    if (ratio < 4.5) failures.push(`contrast ${ratio.toFixed(2)} under 4.5: «${line.text}»`);
  }
  facts.worstContrast = Number(worst.toFixed(2));
  // Rows: the name once, no decimal balance, bars toned by their number.
  const rows = [...document.querySelectorAll<HTMLElement>("[data-account-row]")];
  facts.rows = rows.map((row) => row.getAttribute("data-account-row"));
  for (const row of rows) {
    const id = row.getAttribute("data-account-row")!;
    const name = row.querySelector("[data-account-name]")?.textContent ?? "";
    // A sentence that names its subject (the removal question, a refusal) is not the name said again.
    const text = [...row.querySelectorAll("*")].filter((node) => visible(node) && node.children.length === 0 && !node.closest("[data-account-remove-armed], [data-account-refusal]")).map((node) => node.textContent ?? "").join("\n");
    if (name && text.split(name).length > 2) failures.push(`${id}: the name is said twice`);
    const balance = row.querySelector("[data-account-balance]")?.textContent ?? "";
    if (/[.,]\d{1,2}$|[.,]\d{4,}/.test(balance)) failures.push(`${id}: a decimal balance «${balance}»`);
    for (const fill of row.querySelectorAll<HTMLElement>("[data-meter-fill]")) {
      const left = Number(fill.getAttribute("data-meter-fill"));
      const tone = left <= 10 ? "danger" : left <= 30 ? "warning" : "engine";
      if (fill.getAttribute("data-meter-tone") !== tone) failures.push(`${id}: a ${left}% bar is toned ${fill.getAttribute("data-meter-tone")}`);
    }
    // The design system's one select recipe is the row's form control, not a pill.
    const pills = row.querySelectorAll("[class*='rounded-full'][class*='border'], [class*='bg-card'][class*='border']");
    if ([...pills].some((pill) => pill.tagName !== "SELECT" && pill.textContent?.trim() && visible(pill))) failures.push(`${id}: a pill or a bordered box in the row`);
  }
  facts.credits = rows.filter((row) => row.querySelector("[data-account-spend-credits]")).map((row) => row.getAttribute("data-account-row"));
  // The defining element is on screen, whole, and not hidden by the status.
  const defining = document.querySelector<HTMLElement>(args.target);
  if (!defining) failures.push(`the defining element is missing: ${args.target}`);
  else {
    if (!visible(defining)) failures.push(`the defining element is hidden: ${args.target}`);
    const rect = defining.getBoundingClientRect();
    const box = clip(defining) ?? { top: 0, bottom: args.viewport.height, left: 0, right: args.viewport.width } as DOMRect;
    const popover = defining.closest("[role='tooltip']") !== null;
    const top = popover ? 0 : Math.max(0, box.top);
    const bottom = popover ? args.viewport.height : Math.min(args.viewport.height, box.bottom);
    if (rect.width < 1 || rect.height < 1) failures.push(`the defining element has no box: ${args.target}`);
    else if (rect.top < top - 0.75 || rect.bottom > bottom + 0.75 || rect.left < -0.5 || rect.right > args.viewport.width + 0.5) failures.push(`the defining element is cut: ${args.target} ${Math.round(rect.top)}..${Math.round(rect.bottom)} in ${Math.round(top)}..${Math.round(bottom)}`);
    facts.defining = { text: (defining.textContent ?? "").trim().slice(0, 80), rect: [rect.left, rect.top, rect.right, rect.bottom].map(Math.round) };
  }
  const tooltip = document.querySelector<HTMLElement>("[role='tooltip']");
  if (tooltip) {
    const rect = tooltip.getBoundingClientRect();
    facts.popover = { width: Math.round(rect.width), rect: [rect.left, rect.top, rect.right, rect.bottom].map(Math.round) };
    if (rect.left < 0 || rect.right > args.viewport.width || rect.top < 0 || rect.bottom > args.viewport.height) failures.push("the status popover leaves the viewport");
    if (rect.width > 281) failures.push(`the status popover is ${Math.round(rect.width)} px wide`);
    // Nothing it lies over stays showing half: a line it touches is hidden whole.
    for (const line of document.querySelectorAll<HTMLElement>("[data-account-line]")) {
      if (getComputedStyle(line).visibility === "hidden") continue;
      const range = document.createRange(); range.selectNodeContents(line);
      for (const part of range.getClientRects()) {
        if (part.width > 0.5 && part.left < rect.right && part.right > rect.left && part.top < rect.bottom && part.bottom > rect.top) { failures.push(`the status popover lies on a line it left showing: «${(line.textContent ?? "").slice(0, 30)}»`); break; }
      }
    }
  }
  return { failures, facts };
}

/** The credits line shows exactly where the rule says: paid credits and 5% or less left, or the switch on. */
function creditsExpected(model: Model, engine: RowEngine): string[] {
  if (engine !== "codex") return [];
  return model.codex.accounts.filter((account) => {
    if (account.spendCredits === true) return true;
    const limits = account.limits as { session?: { usedPercent: number } | null; weekly?: { usedPercent: number } | null } | null;
    const left = [limits?.session, limits?.weekly].flatMap((window) => window ? [Math.round(100 - window.usedPercent)] : []);
    return Number((account.paidCredits as { balance?: string } | null)?.balance) > 0 && left.length > 0 && Math.min(...left) <= 5;
  }).map((account) => account.id);
}

export type FrameOptions = {
  browser: Browser;
  base: string;
  out: string;
  routes: ReturnType<typeof accountRowRoutes>;
  surface: RowSurface;
  widths: number[];
  height: number;
  only?: string[];
};

/** Renders every state at every width, in both languages and both schemes; returns the failures with the frame that held them. */
export async function captureAccountRowFrames(options: FrameOptions): Promise<{ frames: number; failures: string[] }> {
  const { browser, base, out, routes, surface, widths, height } = options;
  const phone = surface === "phone";
  fs.mkdirSync(out, { recursive: true });
  const failures: string[] = [];
  const readings: Record<string, unknown> = {};
  let frames = 0;
  const only = options.only?.filter(Boolean) ?? [];
  const states = ROW_STATES.filter((state) => only.length === 0 || only.some((needle) => state.id.includes(needle)));
  for (const width of widths) for (const locale of ["uk", "en"] as const) for (const theme of ["light", "dark"] as const) for (const state of states) {
    routes.control.reset(state.set, state.next ?? null, state.project ?? null, state.reserve ? { [state.engine]: state.reserve } : {}, state.hidden ?? false);
    Object.assign(routes.control.refuse, state.refuse ?? {});
    const key = `${surface}-${width}-${locale}-${theme}-${state.id}`;
    const query = `scenario=account-row&surface=${surface}&engine=${state.engine}${state.next ? `&next=${state.next}` : ""}${state.project ? "&project=atlas" : ""}`;
    const { page, context, pageErrors } = await openFixture(browser, `${base}?${query}`, { width, height }, theme, locale, "no-preference", phone);
    try {
      await page.locator(phone ? "[data-mobile2-account]" : "[data-account-row]").first().waitFor({ timeout: 15_000 }).catch(async (error) => {
        await page.screenshot({ path: path.join(out, `${key}-failed.png`) }).catch(() => {});
        throw new Error(`${key}: no row drew (${pageErrors.join(" | ") || "no page error"}): ${(await page.locator("body").innerText().catch(() => "")).slice(0, 300)} — ${error instanceof Error ? error.message.split("\n")[0] : error}`);
      });
      const before = routes.control.calls.length;
      const target = await state.run(page, surface, locale, routes.control);
      if (!state.inMotion) await settle(page);
      await page.locator(target).first().scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(60);
      const reading = await page.evaluate(measure, { target, phone, viewport: { width, height } });
      const mine = [...reading.failures];
      // Opening, closing and moving between rows send nothing and change no default.
      const sent = routes.control.calls.slice(before);
      if (QUIET_STATES.has(state.id) && sent.length > 0) mine.push(`opening sent ${sent.map((call) => call.method + call.path).join(", ")}`);
      if (state.id === "after-default" && !sent.some((call) => call.path.endsWith("/active"))) mine.push("Make default did not reach the route");
      if (state.id === "after-hide" && !sent.some((call) => call.path === "/api/accounts/inactive" && (call.body as { inactive?: unknown } | null)?.inactive === true)) mine.push("Hide did not reach the route");
      const shown = (reading.facts.credits as string[]).sort().join(",");
      const wanted = creditsExpected(routes.control.model, state.engine).filter((id) => state.id !== "delete-refused" || id !== "studio").sort().join(",");
      if (!phone && shown !== wanted) mine.push(`credits show on [${shown}], the rule says [${wanted}]`);
      if (phone) {
        const onPhone = creditsExpected(routes.control.model, "codex").sort().join(",");
        if (shown !== onPhone) mine.push(`credits show on [${shown}], the rule says [${onPhone}]`);
      }
      if (pageErrors.length) mine.push(`page errors: ${pageErrors.join(" | ")}`);
      if (state.id === "after-default") {
        const focus = await page.evaluate(() => document.activeElement?.getAttribute("data-account-toggle") ?? "");
        if (focus !== "studio") mine.push(`focus is on «${focus}», not on the row's toggle`);
      }
      readings[key] = reading.facts;
      if (mine.length) failures.push(...mine.map((failure) => `${key}: ${failure}`));
      await page.screenshot({ path: path.join(out, `${key}.png`) });
      frames += 1;
    } finally { await context.close(); }
  }
  fs.writeFileSync(path.join(out, "readings.json"), JSON.stringify({ at: new Date().toISOString(), frames, failures, readings }, null, 1));
  return { frames, failures };
}

/** Keyboard: the dot, the name's toggle and the default control are separately reachable and named, the chevron is no stop, and the animation respects reduced motion. */
export async function captureAccountRowKeyboard(options: Pick<FrameOptions, "browser" | "base" | "out" | "routes" | "surface" | "height"> & { width: number }): Promise<string[]> {
  const { browser, base, out, routes, surface, height, width } = options;
  const phone = surface === "phone";
  const failures: string[] = [];
  fs.mkdirSync(out, { recursive: true });
  for (const locale of ["uk", "en"] as const) {
    routes.control.reset("core");
    const { page, context, pageErrors } = await openFixture(browser, `${base}?scenario=account-row&surface=${surface}&engine=codex`, { width, height }, "light", locale, "no-preference", phone);
    try {
      await page.locator("[data-account-row]").first().waitFor();
      const stops = async (count: number) => {
        const names: string[] = [];
        for (let i = 0; i < count; i += 1) {
          await page.keyboard.press("Tab");
          names.push(await page.evaluate(() => {
            const element = document.activeElement as HTMLElement | null;
            return `${element?.getAttribute("data-account-status") !== null ? "dot" : element?.hasAttribute("data-account-toggle") ? "toggle" : element?.hasAttribute("data-account-chevron") ? "chevron" : element?.hasAttribute("data-account-make-default") ? "default" : "other"}:${element?.getAttribute("aria-label") ?? element?.textContent?.trim() ?? ""}`;
          }));
        }
        return names;
      };
      await page.locator(`${rowOf("studio")} [data-account-toggle]`).focus();
      await page.keyboard.press("Enter");
      await settle(page);
      if (await page.locator(toggleOf("studio")).getAttribute("aria-expanded") !== "true") failures.push(`${locale}: Enter on the toggle did not open the row`);
      if (routes.control.calls.length) failures.push(`${locale}: opening by keyboard sent ${routes.control.calls.length} request(s)`);
      const order = await stops(2);
      if (order.some((stop) => stop.startsWith("chevron"))) failures.push(`${locale}: the chevron is a keyboard stop: ${order.join(" > ")}`);
      const first = order[0] ?? "";
      if (!first.startsWith("default:")) failures.push(`${locale}: the default control is not the next stop after the toggle: ${order.join(" > ")}`);
      if (!first.includes(translate(locale, "accounts.makeDefaultAria", { label: "studio" }))) failures.push(`${locale}: the default control is not named «${translate(locale, "accounts.makeDefaultAria", { label: "studio" })}»: ${first}`);
      const names = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-account-row='studio'] button")].filter((button) => button.tabIndex >= 0).map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? ""));
      if (new Set(names).size !== names.length) failures.push(`${locale}: two stops carry the same name: ${names.join(" | ")}`);
      // Back to the default control, and press it from the keyboard.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Enter");
      await page.waitForFunction((scope) => document.querySelector(`${scope} [data-account-row]`)?.getAttribute("data-account-row") === "studio", codexScope(surface));
      await settle(page);
      const focus = await page.evaluate(() => document.activeElement?.getAttribute("data-account-toggle"));
      if (focus !== "studio") failures.push(`${locale}: after Make default focus is on «${focus}», not on the row's toggle`);
      if (routes.control.calls.length !== 1 || !routes.control.calls[0]!.path.endsWith("/active")) failures.push(`${locale}: Make default sent ${JSON.stringify(routes.control.calls)}`);
      await page.keyboard.press("Space");
      await settle(page);
      await page.screenshot({ path: path.join(out, `${surface}-${width}-${locale}-keyboard.png`) });
      if (pageErrors.length) failures.push(`${locale}: page errors ${pageErrors.join(" | ")}`);
    } finally { await context.close(); }
  }
  // Reduced motion: the lines swap at once and no transition runs.
  for (const locale of ["uk", "en"] as const) {
    routes.control.reset("core");
    const { page, context } = await openFixture(browser, `${base}?scenario=account-row&surface=${surface}&engine=codex`, { width, height }, "light", locale, "reduce", phone);
    try {
      await page.locator("[data-account-row]").first().waitFor();
      await page.locator(toggleOf("studio")).click();
      const state = await page.evaluate(() => ({
        running: document.getAnimations().filter((animation) => animation.effect instanceof KeyframeEffect && (animation as CSSTransition).transitionProperty === "grid-template-rows").length,
        open: document.querySelector("[data-account-row='studio'] [data-account-opening]")?.getAttribute("data-account-opening"),
        rows: getComputedStyle(document.querySelector("[data-account-row='studio'] [data-account-opening]")!).gridTemplateRows,
      }));
      if (state.running !== 0) failures.push(`${locale}: ${state.running} height transition(s) run under reduced motion`);
      if (state.open !== "open") failures.push(`${locale}: the row is not open at once under reduced motion (${state.open})`);
    } finally { await context.close(); }
  }
  return failures;
}

/**
 * A row opened below the fold shows what opened: the press is the only thing
 * done, and the row's last control ends whole in every scroller that holds it
 * with its head visible below any sticky header. A row taller than its room
 * aligns its head to the top. Nothing here scrolls on its own, so a missing
 * scroll on open cannot be hidden by the driver.
 */
export async function captureAccountRowReveal(options: Pick<FrameOptions, "browser" | "base" | "out" | "routes" | "surface"> & { width: number; height: number }): Promise<string[]> {
  const { browser, base, out, routes, surface, width, height } = options;
  const phone = surface === "phone";
  const failures: string[] = [];
  fs.mkdirSync(out, { recursive: true });
  for (const locale of ["uk", "en"] as const) for (const motion of ["no-preference", "reduce"] as const) for (const id of ["team-seat", "reserve"]) {
    routes.control.reset("core");
    const { page, context, pageErrors } = await openFixture(browser, `${base}?scenario=account-row&surface=${surface}&engine=codex`, { width, height }, "light", locale, motion, phone);
    const key = `${surface}-${width}x${height}-${locale}-${motion}-reveal-${id}`;
    try {
      await page.locator(rowOf(id)).waitFor();
      // The closed row at the bottom edge of what shows it, then one press on its toggle.
      await page.locator(rowOf(id)).evaluate((row) => row.scrollIntoView({ block: "end" }));
      await page.locator(toggleOf(id)).click();
      await settle(page);
      await page.waitForTimeout(120);
      const reading = await page.evaluate((target) => {
        const row = document.querySelector<HTMLElement>(`[data-account-row="${target}"]`)!;
        const controls = [...row.querySelectorAll<HTMLElement>("[data-account-opening] button")].filter((button) => button.getClientRects().length > 0);
        const last = controls.at(-1) ?? null;
        const head = row.querySelector<HTMLElement>("[data-account-head]")!;
        // What clips the row from outside: every scrolling ancestor, less its sticky header, and the window.
        let top = 0;
        let bottom = window.innerHeight;
        for (let node = row.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          if (!/auto|scroll/.test(getComputedStyle(node).overflowY)) continue;
          const edge = node.getBoundingClientRect();
          const bar = node.querySelector<HTMLElement>(":scope > header");
          top = Math.max(top, edge.top + (bar && getComputedStyle(bar).position === "sticky" ? bar.getBoundingClientRect().height : 0));
          bottom = Math.min(bottom, edge.bottom);
        }
        const rect = (element: HTMLElement | null) => element && { top: element.getBoundingClientRect().top, bottom: element.getBoundingClientRect().bottom };
        return { open: row.querySelector("[data-account-toggle]")?.getAttribute("aria-expanded"), top, bottom, last: rect(last), head: rect(head), row: rect(row) };
      }, id);
      await page.screenshot({ path: path.join(out, `${key}.png`) });
      if (reading.open !== "true") failures.push(`${key}: the press did not open the row`);
      else if (!reading.last || !reading.head || !reading.row) failures.push(`${key}: no control or head to measure`);
      else {
        const room = reading.bottom - reading.top;
        if (reading.head.top < reading.top - 0.75) failures.push(`${key}: the head is cut at the top (${Math.round(reading.head.top)} under ${Math.round(reading.top)})`);
        if (reading.row.bottom - reading.row.top <= room && reading.last.bottom > reading.bottom + 0.75) failures.push(`${key}: the last control ends at ${Math.round(reading.last.bottom)}, past the room's edge ${Math.round(reading.bottom)}`);
        if (reading.row.bottom - reading.row.top > room && Math.abs(reading.head.top - reading.top) > 8) failures.push(`${key}: a row taller than its room has its head at ${Math.round(reading.head.top)}, not at ${Math.round(reading.top)}`);
      }
      if (pageErrors.length) failures.push(`${key}: page errors ${pageErrors.join(" | ")}`);
    } finally { await context.close(); }
  }
  return failures;
}


/* ---------- the week behind each row ---------- */

/** The default account of each engine in the core set: its row draws the line and the guide, without the area. */
const isDefault = new Set(["claude:opus-main", "codex:night-shift"]);

/** Rows whose week ends below the even-pace guide at "now" (burning ahead of pace), and rows above it, in the core set. */
const OVER_PACE = new Set(["night-shift", "team-seat"]);
const UNDER_PACE = new Set(["studio", "backup", "opus-main"]);

type SparkRow = {
  id: string;
  /** The engine whose list holds the row: the phone's screen lists both. */
  engine: string | null;
  height: number;
  spark: null | {
    box: { dx: number; dy: number; dw: number; dh: number };
    pointerEvents: string;
    ariaHidden: string | null;
    areaOpacity: number;
    /** The strokes' opacity as painted: their own times the chart's (a stale reading dims the whole chart). */
    lineOpacity: number;
    guideOpacity: number;
    /** The area's fill reference and the last stop of its horizontal fade (null when the area is flat). */
    areaFill: string;
    fadeEnd: number | null;
    /** The lowest y of the area's outline in the chart's 0–100 box: 100 when it rests on the row's bottom edge. */
    areaFloorY: number | null;
    hasGuide: boolean;
    guideDash: string | null;
    last: { x: number; y: number };
    guideAtLast: number;
    hit: boolean;
    primary: { fg: string; backgrounds: string[]; wash: string; washOpacity: number };
    muted: { fg: string };
  };
};

/** One reading of every row of the open panel: its height, and what sits behind it. */
function readSparklines(): SparkRow[] {
  return [...document.querySelectorAll<HTMLElement>("[data-account-row]")].map((row) => {
    const box = row.getBoundingClientRect();
    const svg = row.querySelector<SVGElement>("svg[data-account-sparkline]");
    const engine = row.closest("[data-mobile2-accounts-engine]")?.getAttribute("data-mobile2-accounts-engine") ?? null;
    if (!svg) return { id: row.getAttribute("data-account-row")!, engine, height: box.height, spark: null };
    const sb = svg.getBoundingClientRect();
    const area = svg.querySelector<SVGElement>("[data-sparkline-area]");
    const line = svg.querySelector<SVGElement>("[data-sparkline-line]")!;
    const guide = svg.querySelector<SVGElement>("[data-sparkline-guide]");
    const points = (line.getAttribute("d") ?? "").match(/-?\d+(\.\d+)?,-?\d+(\.\d+)?/g)!.map((pair) => pair.split(",").map(Number) as [number, number]);
    const guidePoints = (guide?.getAttribute("d") ?? "").match(/-?\d+(\.\d+)?,-?\d+(\.\d+)?/g)?.map((pair) => pair.split(",").map(Number) as [number, number]) ?? [];
    const last = points[points.length - 1]!;
    const guideAtLast = guidePoints.length === 2 ? guidePoints[0]![1] + ((guidePoints[1]![1] - guidePoints[0]![1]) * last[0]) / 100 : NaN;
    const centre = document.elementFromPoint(box.left + box.width / 2, Math.min(Math.max(box.top + box.height / 2, 1), innerHeight - 1));
    const name = row.querySelector<HTMLElement>("[data-account-name]")!;
    const mutedLine = row.querySelector<HTMLElement>("[data-limit-row]") ?? name;
    const backgrounds: string[] = [];
    for (let node: Element | null = row; node; node = node.parentElement) backgrounds.push(getComputedStyle(node).backgroundColor);
    return {
      id: row.getAttribute("data-account-row")!,
      engine,
      height: box.height,
      spark: {
        /* The chart is laid on the row's padding box: the divider above a row is its border, outside it. */
        box: { dx: sb.left - box.left - row.clientLeft, dy: sb.top - box.top - row.clientTop, dw: sb.width - row.clientWidth, dh: sb.height - row.clientHeight },
        pointerEvents: getComputedStyle(svg).pointerEvents,
        ariaHidden: svg.getAttribute("aria-hidden"),
        areaOpacity: area ? Number(getComputedStyle(area).fillOpacity) : 0,
        lineOpacity: Number(getComputedStyle(line).opacity) * Number(getComputedStyle(svg).opacity),
        guideOpacity: guide ? Number(getComputedStyle(guide).opacity) * Number(getComputedStyle(svg).opacity) : 0,
        areaFill: area?.getAttribute("fill") ?? "",
        fadeEnd: (() => {
          const stops = svg.querySelectorAll("linearGradient[data-sparkline-fade] stop");
          return stops.length ? Number(stops[stops.length - 1]!.getAttribute("stop-opacity")) : null;
        })(),
        areaFloorY: area ? Math.max(...(area.getAttribute("d") ?? "").split(/[ML]/).map((pair) => Number(pair.replace("Z", "").trim().split(",")[1])).filter(Number.isFinite)) : null,
        hasGuide: guide !== null,
        guideDash: guide?.getAttribute("stroke-dasharray") ?? null,
        last: { x: last[0], y: last[1] },
        guideAtLast,
        hit: centre !== null && !svg.contains(centre),
        primary: { fg: getComputedStyle(name).color, backgrounds, wash: area ? (svg.querySelector("linearGradient[data-sparkline-fade] stop") ? getComputedStyle(svg.querySelector("linearGradient[data-sparkline-fade] stop")!).stopColor : getComputedStyle(area).fill) : "", washOpacity: area ? Number(getComputedStyle(area).fillOpacity) : 0 },
        muted: { fg: getComputedStyle(mutedLine).color },
      },
    };
  });
}

/** Colour strings as Chrome serialises them, `rgb()` or `color(srgb …)`, as 0–255 channels with alpha. */
function channels(value: string): { r: number; g: number; b: number; a: number } | null {
  const rgb = value.match(/^rgba?\(([^)]+)\)/);
  if (rgb) {
    const [r, g, b, a] = rgb[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: r!, g: g!, b: b!, a: a ?? 1 };
  }
  const srgb = value.match(/^color\(srgb ([^)]+)\)/);
  if (srgb) {
    const [r, g, b, a] = srgb[1]!.split(/[ /]+/).filter(Boolean).map(Number);
    return { r: r! * 255, g: g! * 255, b: b! * 255, a: a ?? 1 };
  }
  return null;
}
const luminance = (c: { r: number; g: number; b: number }) => {
  const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
};
const ratio = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/**
 * The week behind every account row (#1072): the dimmed area, line and even-pace guide the row draws from the series
 * the burndown popover reads. For each engine, width, language and scheme the panel is read twice, once with the
 * history route answering and once with it failing. It fails when a row with a series lacks the chart or a row
 * without one has it; when the chart is not inert, aria-hidden and exactly the row's box; when its fill opacity
 * leaves the one 7% the muted ink's contrast allows (none on the default row), when the area ends in an edge at "now" or matches the default row's wash, or when the line or the guide is painted over 15%; when an over-pace row's line ends above its guide (or an under-pace row's below); when any row's
 * height differs from the no-chart baseline; or when the name or the muted limit text falls under 4.5:1 over the painted
 * stack (the row's own tint included).
 */
export async function captureAccountSparklineFrames(options: Pick<FrameOptions, "browser" | "base" | "out" | "routes" | "surface" | "widths" | "height">): Promise<{ frames: number; failures: string[] }> {
  const { browser, base, out, routes, surface, widths, height } = options;
  const phone = surface === "phone";
  fs.mkdirSync(out, { recursive: true });
  const failures: string[] = [];
  let frames = 0;
  const read = async (key: string, engine: RowEngine, width: number, locale: "en" | "uk", theme: "light" | "dark", history: boolean) => {
    routes.control.reset("core");
    routes.control.history = history;
    // The phone's accounts screen lists both engines under one scroll; the dialog lists one.
    const expected = (phone ? ["claude", "codex"] as const : [engine] as const).flatMap((name) => routes.control.model[name].accounts
      .filter((account) => account.authPresent === true && (account.limits as { weekly?: unknown } | null)?.weekly && !routes.control.noHistory.has(account.id))
      .map((account) => `${name}:${account.id}`));
    const { page, context, pageErrors } = await openFixture(browser, `${base}?scenario=account-row&surface=${surface}&engine=${engine}`, { width, height }, theme, locale, "no-preference", phone);
    try {
      await page.locator("[data-account-row]").first().waitFor({ timeout: 15_000 });
      if (history) {
        await page.waitForFunction((count) => document.querySelectorAll("svg[data-account-sparkline]").length >= count, expected.length, { timeout: 15_000 }).catch(() => {});
      } else await page.waitForTimeout(600);
      await page.waitForTimeout(150);
      const rows = await page.evaluate(readSparklines);
      if (history) {
        await page.locator("[data-account-row]").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, `sparkline-${key}.png`) });
        frames += 1;
      }
      if (pageErrors.length) failures.push(`${key}: page errors ${pageErrors.join(" | ")}`);
      return { rows, expected };
    } finally { await context.close(); }
  };
  for (const width of widths) for (const locale of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const engine of (phone ? ["claude"] : ["claude", "codex"]) as RowEngine[]) {
    const key = `${surface}-${width}-${locale}-${theme}-${phone ? "both" : engine}`;
    const base0 = await read(key, engine, width, locale, theme, false);
    const withChart = await read(key, engine, width, locale, theme, true);
    routes.control.history = false;
    for (const row of base0.rows) if (row.spark) failures.push(`${key}: ${row.id} draws a chart with the history failing`);
    const drawn = withChart.rows.filter((row) => row.spark).map((row) => `${row.engine ?? engine}:${row.id}`).sort();
    if (drawn.join(",") !== [...withChart.expected].sort().join(",")) failures.push(`${key}: charts on [${drawn}], the series are for [${[...withChart.expected].sort()}]`);
    if (withChart.rows.length < 2 || !withChart.rows.some((row) => !row.spark)) failures.push(`${key}: the scene has no row without a series`);
    const defaultWash = new Map<string, { r: number; g: number; b: number }>();
    const areaPaint: { id: string; engine: string; painted: { r: number; g: number; b: number } }[] = [];
    for (const row of withChart.rows) {
      const before = base0.rows.find((candidate) => candidate.id === row.id);
      if (!before) { failures.push(`${key}: ${row.id} is missing from the baseline`); continue; }
      if (Math.abs(before.height - row.height) > 0.5) failures.push(`${key}: ${row.id} is ${row.height} px high with the chart and ${before.height} without`);
      const spark = row.spark;
      if (!spark) continue;
      if (spark.pointerEvents !== "none") failures.push(`${key}: ${row.id}'s chart has pointer-events ${spark.pointerEvents}`);
      if (spark.ariaHidden !== "true") failures.push(`${key}: ${row.id}'s chart is not aria-hidden`);
      if (!spark.hit) failures.push(`${key}: ${row.id}'s centre hits the chart`);
      if (Math.abs(spark.box.dx) > 0.5 || Math.abs(spark.box.dy) > 0.5 || Math.abs(spark.box.dw) > 0.5 || Math.abs(spark.box.dh) > 0.5) failures.push(`${key}: ${row.id}'s chart is not the row's box ${JSON.stringify(spark.box)}`);
      // The default account's row draws no area (its own tint is already behind its text); every other row draws it at the one low opacity.
      if (isDefault.has(`${row.engine ?? engine}:${row.id}`) ? spark.areaOpacity !== 0 : Math.abs(spark.areaOpacity - 0.07) > 0.001) failures.push(`${key}: ${row.id}'s area opacity is ${spark.areaOpacity}`);
      if (!spark.hasGuide || spark.guideDash !== "3 3") failures.push(`${key}: ${row.id} has no dashed even-pace guide`);
      // The strokes sit in the dimmed 8–15% band as painted, so neither strikes through a name, a figure or a date.
      if (!(spark.lineOpacity >= 0.04 && spark.lineOpacity <= 0.15 + 1e-9)) failures.push(`${key}: ${row.id}'s line is painted at ${spark.lineOpacity} opacity`);
      if (!(spark.guideOpacity >= 0.04 && spark.guideOpacity <= 0.15 + 1e-9)) failures.push(`${key}: ${row.id}'s guide is painted at ${spark.guideOpacity} opacity`);
      // The area rests on the row's bottom edge, so no strip of plain card shows between it and the divider.
      if (spark.areaOpacity > 0 && spark.areaFloorY !== 100) failures.push(`${key}: ${row.id}'s area stops at y=${spark.areaFloorY} above the row's bottom edge`);
      // The area fades to nothing at "now": no edge of it crosses a word.
      if (spark.areaOpacity > 0 && spark.fadeEnd !== 0) failures.push(`${key}: ${row.id}'s area ends in an edge at "now" (last stop opacity ${spark.fadeEnd})`);
      if (!(spark.last.x > 0 && spark.last.x < 100)) failures.push(`${key}: ${row.id}'s line ends at x=${spark.last.x}, not at "now"`);
      if (OVER_PACE.has(row.id) && !(spark.last.y > spark.guideAtLast)) failures.push(`${key}: ${row.id} is over pace but its line ends above the guide (${spark.last.y} vs ${spark.guideAtLast})`);
      if (UNDER_PACE.has(row.id) && !(spark.last.y < spark.guideAtLast)) failures.push(`${key}: ${row.id} is under pace but its line ends below the guide (${spark.last.y} vs ${spark.guideAtLast})`);
      // The surface under the text: the first opaque background above the row, with the row's own translucent tints laid over it,
      // then the chart's area over those.
      const stack = spark.primary.backgrounds.map(channels);
      const opaque = stack.findIndex((color) => (color?.a ?? 0) >= 0.99);
      const fg = channels(spark.primary.fg), mutedFg = channels(spark.muted.fg), wash = spark.primary.wash ? channels(spark.primary.wash) : null;
      if (opaque < 0 || !fg || !mutedFg || (spark.areaOpacity > 0 && !wash)) { failures.push(`${key}: ${row.id}'s colours are unreadable (${spark.primary.fg} | ${spark.primary.backgrounds.join(" / ")} | ${spark.primary.wash} | ${spark.muted.fg})`); continue; }
      const over = (below: { r: number; g: number; b: number }, layer: { r: number; g: number; b: number; a: number }) => ({ r: below.r * (1 - layer.a) + layer.r * layer.a, g: below.g * (1 - layer.a) + layer.g * layer.a, b: below.b * (1 - layer.a) + layer.b * layer.a });
      let today: { r: number; g: number; b: number } = stack[opaque]!;
      for (let i = opaque - 1; i >= 0; i -= 1) if (stack[i] && stack[i]!.a > 0) today = over(today, stack[i]!);
      const painted = wash ? over(today, { ...wash, a: spark.areaOpacity }) : today;
      if (isDefault.has(`${row.engine ?? engine}:${row.id}`)) defaultWash.set(row.engine ?? engine, today);
      else if (wash) areaPaint.push({ id: row.id, engine: row.engine ?? engine, painted });
      for (const [what, ink] of [["name", fg], ["muted text", mutedFg]] as const) {
        if (ratio(ink, painted) < 4.5) failures.push(`${key}: ${row.id}'s ${what} is ${ratio(ink, painted).toFixed(2)}:1 over the chart, ${ratio(ink, today).toFixed(2)}:1 without it`);
      }
    }
    // The default row is the only one painted in its engine's wash: another row's area, at its strongest, differs from it.
    for (const paint of areaPaint) {
      const wash = defaultWash.get(paint.engine);
      if (wash && Math.max(Math.abs(paint.painted.r - wash.r), Math.abs(paint.painted.g - wash.g), Math.abs(paint.painted.b - wash.b)) < 3) failures.push(`${key}: ${paint.id}'s area is painted in the default row's wash`);
    }
  }
  fs.writeFileSync(path.join(out, "sparkline.json"), JSON.stringify({ at: new Date().toISOString(), surface, frames, failures }, null, 1));
  return { frames, failures };
}
