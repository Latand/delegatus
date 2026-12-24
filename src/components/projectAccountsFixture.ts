/*
 * A project's accounts answered from memory, for the panel's tests and its
 * browser frames: the accounts, the project view and its one mutation, and the
 * week behind each account. Every name is invented.
 */

export const FIXTURE_NOW = Date.UTC(2026, 11, 21, 14, 0) / 1000;
export const FIXTURE_PROJECT = "Solstice";
const DAY = 86_400;
const at = (day: number, hour: number, minute: number) => Date.UTC(2026, 11, day, hour, minute) / 1000;

type Engine = "claude" | "codex";
export type ProjectAccountsScenario = "open" | "any" | "idle" | "inherited" | "within" | "failed" | "unavailable" | "exhausted" | "same" | "empty";
interface Row { id: string; label: string; health: "ready" | "ended" | "signed_out"; week?: [left: number, resetsAt: number]; session?: [left: number, resetsAt: number]; hidden?: boolean }

const CATALOG: Row[] = [
  { id: "kite", label: "Kestrel · First satellite visibility tests II", health: "ready", week: [63, at(26, 10, 0)], session: [84, at(21, 15, 40)] },
  { id: "moss", label: "Lichen", health: "ready", week: [6, at(24, 10, 0)], session: [52, at(21, 16, 15)] },
  { id: "sun", label: "Sundial", health: "ready", week: [38, at(25, 10, 0)], session: [71, at(21, 14, 20)] },
  { id: "snow", label: "Snowdrop", health: "ended" },
  { id: "sky", label: "Lily Hill", health: "signed_out" },
  { id: "bay", label: "Tidepool", health: "ready", week: [47, at(27, 10, 0)], session: [90, at(21, 17, 25)], hidden: true },
];

export type SaveRefusal = { status: number; error: string };

export function projectAccountsFixture(initial: ProjectAccountsScenario = "open", engine: Engine = "claude") {
  const control = {
    scenario: initial, engine,
    bound: null as string[] | null,
    active: "moss",
    rows: [] as Row[],
    /** The next saves answer with this instead of being recorded. */
    refuse: null as SaveRefusal | null,
    /** Holds every save until it resolves. */
    hold: null as Promise<void> | null,
    saves: [] as { accountIds: string[] | null; expected: string[] | null }[],
    /** What each save said it was looking at besides the project's own list. */
    seen: [] as { workspace: string[] | null; accounts: string[] }[],
    /** The workspace's list, when the scenario's own does not stand. */
    workspace: undefined as string[] | null | undefined,
    calls: [] as { path: string; body: unknown }[],
    history: true,
    /** Who put the open turn on its account. */
    actor: "operator" as "operator" | "agent",
    reads: 0,
    reset(scenario: ProjectAccountsScenario, of: Engine = "claude") {
      Object.assign(control, {
        scenario, engine: of, active: "moss", refuse: null, hold: null, saves: [], seen: [], workspace: undefined, calls: [], history: true, actor: "operator", reads: 0,
        rows: scenario === "empty" ? [] : CATALOG.map((row) => scenario === "exhausted" && row.week ? { ...row, week: [0, row.week[1]] } : { ...row }),
        bound: scenario === "any" || scenario === "idle" || scenario === "inherited" || scenario === "empty" ? null : scenario === "unavailable" ? ["sky"] : ["kite", "moss"],
      });
    },
  };
  control.reset(initial, engine);

  const workspace = () => control.workspace !== undefined ? control.workspace : control.scenario === "inherited" || control.scenario === "within" ? ["kite", "sun"] : null;
  const allowed = () => {
    const list = workspace();
    return control.bound ? control.bound.filter((id) => !list || list.includes(id)) : list;
  };
  const engineView = () => {
    const pool = allowed();
    const named = (id: string) => ({ accountId: id, label: control.rows.find((row) => row.id === id)?.label ?? id });
    const ids = pool ?? control.rows.map((row) => row.id);
    const next = control.scenario === "exhausted" ? undefined : control.rows.find((row) => ids.includes(row.id) && row.health === "ready" && !row.hidden);
    /* The busy accounts include ones that cannot be working: their turns were left open. */
    const quiet = ["idle", "unavailable", "exhausted", "empty"].includes(control.scenario);
    const carrying = quiet ? [] : [control.scenario === "same" ? "kite" : "sun", "snow", "sky", "departed"];
    return {
      engine: control.engine, restricted: pool !== null, allowed: ids.map(named), carrying: carrying.map(named), idle: quiet, outsidePool: [],
      nextChosenAccountId: next?.id ?? null, launchable: next !== undefined, accounts: control.rows.map((row) => named(row.id)), bound: control.bound, workspace: workspace(),
      named: quiet ? [] : [{ accountId: "sun", at: new Date(at(21, 13, 6) * 1000).toISOString(), actor: control.actor, how: "launch" }],
      unfit: control.rows.filter((row) => row.health !== "ready").map((row) => ({ accountId: row.id, reason: row.health === "ended" ? "subscription_ended" : "signed_out" })),
    };
  };
  const view = () => ({ project: FIXTURE_PROJECT, projectName: FIXTURE_PROJECT, engines: { [control.engine]: engineView() } });
  const account = (row: Row) => ({
    id: row.id, label: row.label, kind: "managed", authPresent: row.health !== "signed_out", loginPending: false,
    loginState: row.health === "signed_out" ? "idle" : "authenticated", deviceAuth: null,
    auth: { state: row.health === "signed_out" ? "signed_out" : row.health === "ended" ? "unknown" : "authenticated", plan: row.health === "ready" ? "max" : null },
    limits: row.week && row.session ? {
      state: "fresh", checkedAt: new Date(FIXTURE_NOW * 1000).toISOString(),
      session: { usedPercent: 100 - row.session[0], resetsAt: row.session[1], windowMinutes: 300 },
      weekly: { usedPercent: 100 - row.week[0], resetsAt: row.week[1], windowMinutes: 10_080 }, tiers: [],
    } : { state: "unavailable", session: null, weekly: null, tiers: [] },
  });
  const accounts = () => {
    const side = { active: control.rows.length ? control.active : "", cli: "found", accounts: control.rows.filter((row) => !row.hidden).map(account), inactive: control.rows.filter((row) => row.hidden).map(account) };
    const none = { active: "", cli: "found", accounts: [], inactive: [] };
    return { claude: none, codex: none, [control.engine]: side };
  };
  const recorded = async (request: Request) => {
    const body = await request.json() as Record<string, unknown>;
    control.calls.push({ path: new URL(request.url).pathname, body });
    return body;
  };

  const routes: Record<string, (request: Request) => Response | Promise<Response>> = {
    "/api/accounts": () => Response.json(accounts()),
    "/api/transfer/accounts": () => Response.json({ ok: true, result: [] }),
    "/api/account-project-bindings": async (request) => {
      if (request.method === "GET") {
        control.reads += 1;
        return control.scenario === "failed" ? Response.json({ error: "RECORD_UNREADABLE", bindings: [] }, { status: 409 }) : Response.json(view());
      }
      const body = await recorded(request) as { accountIds: string[] | null; expected: string[] | null; expectedWorkspace: string[] | null; expectedAccounts: string[] };
      control.saves.push({ accountIds: body.accountIds, expected: body.expected });
      control.seen.push({ workspace: body.expectedWorkspace, accounts: body.expectedAccounts });
      if (control.hold) await control.hold;
      if (control.refuse) return Response.json({ error: control.refuse.error, ...(control.refuse.error === "CHANGED" ? { project: view() } : {}) }, { status: control.refuse.status });
      /* The route's own guard: a choice made over a view that has moved is not recorded. */
      const moved = JSON.stringify([...control.bound ?? []].sort()) !== JSON.stringify([...body.expected ?? []].sort())
        || JSON.stringify(workspace()) !== JSON.stringify(body.expectedWorkspace)
        || (control.bound === null && body.accountIds !== null && control.rows.some((row) => !body.expectedAccounts.includes(row.id)));
      if (moved) return Response.json({ error: "CHANGED", project: view() }, { status: 409 });
      control.bound = body.accountIds;
      return Response.json({ ok: true, changed: true, project: view() });
    },
    "/api/limits/history": (request) => {
      if (!control.history) return new Response("{}", { status: 500 });
      const id = new URL(request.url).searchParams.get("account") ?? "";
      const week = control.rows.find((row) => row.id === id)?.week;
      const start = week ? week[1] - 7 * DAY : null;
      const parts = [0, .08, .1, .32, .36, .37, .65, .71, .72, .89, .93, 1];
      const weekly = { windowStart: start, resetsAt: week?.[1] ?? null, windowSeconds: 7 * DAY,
        samples: week && start !== null ? parts.map((part, index) => ({ t: start + (FIXTURE_NOW - start) * index / (parts.length - 1), remaining: 100 - (100 - week[0]) * part })) : [] };
      const series = { session: { windowStart: null, resetsAt: null, windowSeconds: 18_000, samples: [] }, weekly };
      return Response.json({ claude: series, codex: series, claudeAccountId: id, codexAccountId: id, historySince: null });
    },
    "/api/accounts/inactive": async (request) => {
      const body = await recorded(request);
      const row = control.rows.find((item) => item.id === body.accountId);
      if (row) row.hidden = body.inactive === true;
      return Response.json({ ok: true });
    },
  };
  for (const name of ["claude", "codex"]) {
    routes[`/api/accounts/${name}/active`] = async (request) => {
      control.active = String((await recorded(request)).id);
      return Response.json({ ok: true });
    };
  }
  return { routes, control };
}
