import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { onAccountPanelRequest, type AccountPanelRequest } from "@/lib/accounts/openPanel";
import { getLocale, setLocale, translate, type Locale } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom } from "@/test-helpers/onboardingDom";

import { FIXTURE_NOW, FIXTURE_PROJECT, projectAccountsFixture, type ProjectAccountsScenario } from "./projectAccountsFixture";

installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const { resetEngineAccountsStoresForTests, useEngineAccounts } = await import("@/hooks/useEngineAccounts");
const { MobileProjectAccountsSheet, ProjectAccounts } = await import("./ProjectAccounts");
const { resetProjectAccountsStoresForTests } = await import("./projectAccountsStore");

const realFetch = globalThis.fetch;
const locale = getLocale();
let mounted: { root: Root; host: HTMLDivElement } | null = null;

const unmount = async () => {
  if (!mounted) return;
  const { root, host } = mounted;
  mounted = null;
  await act(async () => root.unmount());
  host.remove();
};
beforeEach(() => {
  setSystemTime(new Date(FIXTURE_NOW * 1000));
  setLocale("en");
});
afterEach(async () => {
  await unmount();
  globalThis.fetch = realFetch;
  resetEngineAccountsStoresForTests();
  resetProjectAccountsStoresForTests();
  setLocale(locale);
  setSystemTime();
});

/** Every request already sent has been answered and drawn. */
const settle = async () => {
  for (let turn = 0; turn < 12; turn += 1) await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
};
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("nothing to press");
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const serve = (routes: Record<string, (request: Request) => Response | Promise<Response>>) => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), "http://127.0.0.1:8898"), init);
    const route = routes[new URL(request.url).pathname];
    return route ? await route(request) : new Response(null, { status: 204 });
  }) as typeof fetch;
};
const draw = async (node: React.ReactNode) => {
  await unmount();
  const host = document.createElement("div");
  document.body.append(host);
  mounted = { root: createRoot(host), host };
  await act(async () => mounted!.root.render(node));
  await settle();
  return host;
};
async function openPanel(scenario: ProjectAccountsScenario, engine: "claude" | "codex" = "claude") {
  const server = projectAccountsFixture(scenario, engine);
  serve(server.routes);
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  await click(host.querySelector(`[data-account-switch-engine="${engine}"] button`));
  const panel = host.querySelector<HTMLElement>(`[data-project-accounts-panel="${engine}"]`)!;
  const row = (id: string) => panel.querySelector<HTMLElement>(`[data-account-row="${id}"]`)!;
  const tick = (id: string) => row(id).querySelector<HTMLInputElement>("[data-account-choice]")!;
  return {
    host, panel, row, tick, control: server.control,
    any: () => panel.querySelector<HTMLInputElement>("[data-account-any]"),
    alert: () => [...panel.querySelectorAll('[role="alert"]')].map((node) => node.textContent),
    /** The rows under each heading, in the order they stand. */
    groups: () => {
      const out: Record<string, string[]> = {};
      let group = "";
      for (const node of panel.querySelectorAll("[data-account-group], [data-account-row]")) {
        if (node.hasAttribute("data-account-group")) out[group = node.getAttribute("data-account-group")!] = [];
        else out[group]?.push(node.getAttribute("data-account-row")!);
      }
      return out;
    },
  };
}
const words = (key: Parameters<typeof translate>[1], values?: Record<string, string>, of: Locale = "en") => translate(of, key, values);

test.each(["claude", "codex"] as const)("each %s account stands once, ticked under the project's group or unticked under the other", async (engine) => {
  const { panel, groups, tick, any } = await openPanel("open", engine);
  expect(groups()).toEqual({ here: ["kite", "moss"], elsewhere: ["sun", "snow", "sky"] });
  expect(["kite", "moss", "sun", "snow", "sky"].map((id) => tick(id).checked)).toEqual([true, true, false, false, false]);
  expect([...panel.querySelectorAll("[data-account-group]")].map((node) => node.textContent)).toEqual(["For this project2", "Not for this project3"]);
  const boxes = [...panel.querySelectorAll('input[type="checkbox"]')];
  expect(boxes[0]).toBe(any()!);
  expect(any()!.checked).toBe(false);
  expect(boxes.slice(1).every((box) => box.closest("[data-account-row]"))).toBe(true);
  expect(tick("sun").getAttribute("aria-label")).toBe("For this project · Sundial");
  expect(panel.textContent).toContain(words("projectAccounts.effect"));
});

test("a tick moves its account at once and is saved behind it as the whole list", async () => {
  const { control, groups, tick } = await openPanel("open");
  let release = () => {};
  control.hold = new Promise((resolve) => { release = resolve; });
  await click(tick("sun"));
  /* The answer is still on its way: the row has already moved and keeps the focus. */
  expect(groups()).toEqual({ here: ["kite", "moss", "sun"], elsewhere: ["snow", "sky"] });
  expect(document.activeElement).toBe(tick("sun"));
  expect(control.saves).toEqual([{ accountIds: ["kite", "moss", "sun"], expected: ["kite", "moss"] }]);
  await act(async () => release());
  await settle();
  expect(control.bound).toEqual(["kite", "moss", "sun"]);
  expect(tick("sun").checked).toBe(true);
});

test("ticks pressed while a save is on its way end in the last choice, each save naming the list before it", async () => {
  const { control, tick, groups } = await openPanel("open");
  let release = () => {};
  control.hold = new Promise((resolve) => { release = resolve; });
  await click(tick("sun"));
  await click(tick("moss"));
  await click(tick("snow"));
  expect(control.saves).toHaveLength(1);
  await act(async () => release());
  await settle();
  expect(control.saves).toEqual([
    { accountIds: ["kite", "moss", "sun"], expected: ["kite", "moss"] },
    { accountIds: ["kite", "sun", "snow"], expected: ["kite", "moss", "sun"] },
  ]);
  expect(groups()).toEqual({ here: ["kite", "sun", "snow"], elsewhere: ["moss", "sky"] });
});

test("unticking one account of any keeps the others, and any comes back with its own box", async () => {
  const { control, tick, any, groups } = await openPanel("any");
  expect(any()!.checked).toBe(true);
  expect(groups()).toEqual({ here: ["kite", "moss", "sun", "snow", "sky"] });
  await click(tick("moss"));
  expect(any()!.checked).toBe(false);
  /* The hidden account was allowed too, and stays so. */
  expect(control.bound).toEqual(["kite", "sun", "snow", "sky", "bay"]);
  await click(any());
  expect(control.bound).toBeNull();
  expect(tick("moss").checked).toBe(true);
});

test("ticking every row by hand limits the project to those rows", async () => {
  const { control, tick, any } = await openPanel("open");
  for (const id of ["sun", "snow", "sky"]) await click(tick(id));
  expect(["kite", "moss", "sun", "snow", "sky"].every((id) => tick(id).checked)).toBe(true);
  expect(any()!.checked).toBe(false);
  expect(control.bound).toEqual(["kite", "moss", "sun", "snow", "sky"]);
});

test("the last account stays ticked, and the panel says why", async () => {
  const { control, tick, alert } = await openPanel("open");
  await click(tick("kite"));
  await click(tick("moss"));
  expect(tick("moss").checked).toBe(true);
  expect(control.bound).toEqual(["moss"]);
  expect(alert()).toEqual([words("projectAccounts.keepOne")]);
  await click(tick("kite"));
  expect(alert()).toEqual([]);
});

test.each([
  [{ status: 500, error: "STORE_ERROR" }, "projectAccounts.saveRefused"],
  [{ status: 503, error: "BUSY" }, "projectAccounts.saveBusy"],
  [{ status: 409, error: "RECORD_UNREADABLE" }, "projectAccounts.saveDamaged"],
  [{ status: 409, error: "CHANGED" }, "projectAccounts.saveChanged"],
] as const)("a save refused with %o puts the tick back and says why", async (refusal, key) => {
  const { control, tick, alert, groups } = await openPanel("open");
  control.refuse = refusal;
  await click(tick("sun"));
  expect(tick("sun").checked).toBe(false);
  expect(groups()).toEqual({ here: ["kite", "moss"], elsewhere: ["sun", "snow", "sky"] });
  expect(alert()).toEqual([words(key)]);
  control.refuse = null;
  await click(tick("sun"));
  expect(tick("sun").checked).toBe(true);
  expect(alert()).toEqual([]);
});

test("a save with no answer puts the box for any account back too", async () => {
  const { panel, any, alert, control } = await openPanel("open");
  const answered = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") throw new TypeError("Failed to fetch");
    return answered(input, init);
  }) as typeof fetch;
  await click(any());
  expect(any()!.checked).toBe(false);
  expect(control.bound).toEqual(["kite", "moss"]);
  expect(alert()).toEqual([words("projectAccounts.saveOffline")]);
  expect(panel.isConnected).toBe(true);
});

test("a list changed elsewhere is drawn as it now is", async () => {
  const { control, tick, groups } = await openPanel("open");
  control.bound = ["moss", "sun"];
  control.refuse = { status: 409, error: "CHANGED" };
  await click(tick("snow"));
  expect(groups()).toEqual({ here: ["moss", "sun"], elsewhere: ["kite", "snow", "sky"] });
});

test("the row says who works now and who is next, and an account that cannot work is neither", async () => {
  const { panel, row } = await openPanel("open");
  const claims = (id: string) => [...row(id).querySelectorAll("[data-account-assignment] > span")].map((node) => node.textContent);
  expect(claims("sun")).toEqual(["Working now"]);
  expect(claims("kite")).toEqual(["Next launch"]);
  expect(row("sun").querySelector("[data-account-named]")?.textContent).toMatch(/^You started this work manually at\s\d\d:06\.$/);
  /* The server lists open turns on these two as well. */
  for (const [id, reason] of [["snow", "Subscription ended"], ["sky", "Signed out"]] as const) {
    expect(claims(id)).toEqual([]);
    expect(row(id).querySelector("[data-account-reason]")?.textContent).toBe(reason);
    expect(row(id).querySelector('[role="meter"]')).toBeNull();
  }
  await click(panel.querySelector("[data-project-accounts-hidden]"));
  expect(claims("bay")).toEqual([]);
  expect(row("bay").querySelector('[data-account-reason="hidden"]')?.textContent).toBe("Hidden");
});

test("a forecast that names an account without a sign-in is not repeated", async () => {
  const server = projectAccountsFixture("open");
  const read = server.routes["/api/account-project-bindings"]!;
  serve({ ...server.routes, "/api/account-project-bindings": async (request) => {
    const body = await (await read(request)).json() as { engines: { claude: Record<string, unknown> } };
    return Response.json({ ...body, engines: { claude: { ...body.engines.claude, bound: ["kite", "sky"], nextChosenAccountId: "sky" } } });
  } });
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  await click(host.querySelector("[data-account-switch-engine] button"));
  expect(host.querySelector("[data-next]")).toBeNull();
  expect(host.querySelector("[data-project-accounts-none]")).toBeNull();
});

test("the week comes first with its share and day, then the five hours with their time", async () => {
  const { row } = await openPanel("open");
  const lines = [...row("kite").querySelectorAll("[data-limit-row]")];
  expect(lines.map((line) => line.getAttribute("data-limit-row"))).toEqual(["weekly", "session"]);
  expect(lines[0]!.textContent).toMatch(/^Weekly63%26 Dec$/);
  expect(lines[1]!.textContent).toMatch(/^5 hours84%\d\d:40$/);
  expect(lines[0]!.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("63");
  expect(row("moss").querySelector('[data-limit-row="weekly"]')?.getAttribute("data-low")).toBe("true");
  expect(row("kite").querySelector('[data-low]')).toBeNull();
});

test("a press on a row only opens or closes it; its default is a control of its own", async () => {
  const { control, row, panel } = await openPanel("open");
  const toggle = (id: string) => row(id).querySelector<HTMLElement>("[data-account-toggle]")!;
  await click(toggle("kite"));
  expect(toggle("kite").getAttribute("aria-expanded")).toBe("true");
  expect(row("kite").querySelector('[data-account-week="line"] svg')).not.toBeNull();
  await click(toggle("sun"));
  expect(panel.querySelectorAll('[aria-expanded="true"][data-account-toggle]')).toHaveLength(1);
  await click(toggle("sun"));
  expect(panel.querySelectorAll('[aria-expanded="true"][data-account-toggle]')).toHaveLength(0);
  expect(control.calls).toEqual([]);
  expect(row("moss").querySelector("[data-account-default]")).not.toBeNull();
  await click(toggle("kite"));
  await click(row("kite").querySelector("[data-account-make-default]"));
  expect(control.calls.map((call) => [call.path, (call.body as { id: string }).id])).toEqual([["/api/accounts/claude/active", "kite"]]);
  expect(row("kite").querySelector("[data-account-default]")).not.toBeNull();
  expect(row("moss").querySelector("[data-account-default]")).toBeNull();
  expect(control.bound).toEqual(["kite", "moss"]);
});

test("an opened row says when there is no history and when it could not be read", async () => {
  const { control, row } = await openPanel("open");
  await click(row("snow").querySelector("[data-account-toggle]"));
  expect(row("snow").querySelector("[data-account-week]")?.textContent).toBe("Week so farNo history");
  expect(row("snow").querySelector("[data-account-make-default]")).toBeNull();
  control.history = false;
  await click(row("sun").querySelector("[data-account-toggle]"));
  expect(row("sun").querySelector("[data-account-week]")?.textContent).toContain(words("projectAccounts.weekFailed"));
});

test("Escape closes the opened row first and the panel after it", async () => {
  const { host, row, panel } = await openPanel("open");
  const escape = () => act(async () => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await click(row("kite").querySelector("[data-account-toggle]"));
  await escape();
  expect(row("kite").querySelector("[data-account-toggle]")?.getAttribute("aria-expanded")).toBe("false");
  await escape();
  expect(host.querySelector("[data-project-accounts-panel]")).toBeNull();
});

test("a project that inherits its workspace's choice shows it and offers no change", async () => {
  const { panel, groups, any } = await openPanel("inherited");
  expect(panel.querySelector("[data-project-accounts-inherited]")?.textContent).toBe(words("projectAccounts.inherited"));
  expect(any()).toBeNull();
  expect(groups()).toEqual({ here: ["kite", "sun"], elsewhere: ["moss", "snow", "sky"] });
  expect([...panel.querySelectorAll<HTMLInputElement>("[data-account-choice]")].every((box) => box.disabled)).toBe(true);
});

test("a project's own list cannot reach past its workspace's", async () => {
  const { panel, groups, tick, row, any } = await openPanel("within");
  expect(panel.querySelector("[data-project-accounts-inherited]")?.textContent).toBe(words("projectAccounts.withinWorkspaceBarred"));
  expect(any()).toBeNull();
  expect(groups()).toEqual({ here: ["kite"], elsewhere: ["moss", "sun", "snow", "sky"] });
  expect(["kite", "moss", "sun"].map((id) => tick(id).disabled)).toEqual([false, true, false]);
  expect(row("moss").querySelector("[data-account-barred]")).toBeNull();
  /* The reason is the box's own description, and a line of the row once it is open. */
  const described = (id: string) => tick(id).getAttribute("aria-describedby");
  expect(["moss", "snow", "sky"].map((id) => document.getElementById(described(id)!)?.textContent)).toEqual(Array(3).fill(words("projectAccounts.barred")));
  expect([described("kite"), described("sun")]).toEqual([null, null]);
  await click(row("moss").querySelector("[data-account-toggle]"));
  expect(row("moss").querySelector("[data-account-barred]")?.textContent).toBe(words("projectAccounts.barred"));
  await click(row("sun").querySelector("[data-account-toggle]"));
  expect(row("sun").querySelector("[data-account-barred]")).toBeNull();
});

test("a workspace that allows every account in sight explains no dimmed box", async () => {
  const server = projectAccountsFixture("within");
  server.control.rows = server.control.rows.filter((row) => row.id === "kite" || row.id === "sun");
  serve(server.routes);
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  await click(host.querySelector("[data-account-switch-engine] button"));
  expect(host.querySelector("[data-project-accounts-inherited]")?.textContent).toBe(words("projectAccounts.withinWorkspace"));
});

test("a view that could not be read says so, offers no ticks and reads again", async () => {
  const { control, panel, alert, groups, row } = await openPanel("failed");
  expect(alert()[0]).toContain(words("projectAccounts.loadFailed"));
  expect(panel.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(panel.querySelector("[data-current], [data-next]")).toBeNull();
  /* The accounts themselves are known: their quota and history stay. */
  expect(row("kite").querySelectorAll('[role="meter"]')).toHaveLength(2);
  control.scenario = "open";
  await click(panel.querySelector("[data-project-accounts-retry]"));
  expect(alert()).toEqual([]);
  expect(groups()).toEqual({ here: ["kite", "moss"], elsewhere: ["sun", "snow", "sky"] });
});

test("with no account ready the panel says so and its one filled button leads to the sign-in", async () => {
  const { host, panel } = await openPanel("unavailable");
  const asked: AccountPanelRequest[] = [];
  const stop = onAccountPanelRequest((request) => asked.push(request));
  try {
    expect(panel.querySelector("[data-project-accounts-none]")?.textContent).toBe("No account is ready to launch.Sign in");
    await click(panel.querySelector("[data-project-accounts-sign-in]"));
    expect(asked).toEqual([{ engine: "claude", accountId: "sky" }]);
    expect(host.querySelector("[data-project-accounts-panel]")).toBeNull();
  } finally { stop(); }
});

test("accounts out of quota are not asked to sign in", async () => {
  const server = projectAccountsFixture("exhausted");
  serve(server.routes);
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  await click(host.querySelector("[data-account-switch-engine] button"));
  expect(host.querySelector("[data-project-accounts-none]")?.textContent).toBe("No account is ready to launch.");
  expect(host.querySelector("[data-project-accounts-sign-in]")).toBeNull();
});

test.each(["claude", "codex"] as const)("an idle project that allows any account still has its switch, and says no work is running on %s accounts", async (engine) => {
  const { panel, any } = await openPanel("idle", engine);
  expect(any()!.checked).toBe(true);
  expect(panel.querySelector("[data-project-accounts-idle]")?.textContent).toBe(words("projectAccounts.idle", { engine: engine === "claude" ? "Claude" : "Codex" }));
  expect(panel.querySelector("[data-next]")?.getAttribute("data-account-row")).toBe("kite");
});

test.each([["an open turn has no recorded account", false], ["the server does not say", undefined]] as const)("with no account shown working the panel claims nothing when %s", async (_, idle) => {
  const server = projectAccountsFixture("idle");
  const read = server.routes["/api/account-project-bindings"]!;
  serve({ ...server.routes, "/api/account-project-bindings": async (request) => {
    const body = await (await read(request)).json() as { engines: { claude: Record<string, unknown> } };
    return Response.json({ ...body, engines: { claude: { ...body.engines.claude, idle } } });
  } });
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  await click(host.querySelector("[data-account-switch-engine] button"));
  expect(host.querySelectorAll("[data-account-row]").length).toBeGreaterThan(0);
  expect(host.querySelector("[data-current]")).toBeNull();
  expect(host.querySelector("[data-project-accounts-idle]")).toBeNull();
});

test("Show returns a hidden account to the list", async () => {
  const { control, panel, groups } = await openPanel("open");
  const fold = () => panel.querySelector("[data-project-accounts-hidden]");
  expect(fold()?.textContent).toBe("Inactive1");
  expect(panel.querySelector('[data-account-row="bay"]')).toBeNull();
  await click(fold());
  await click(panel.querySelector('[data-account-show="bay"]'));
  expect(control.calls).toEqual([{ path: "/api/accounts/inactive", body: { engine: "claude", accountId: "bay", inactive: false } }]);
  expect(fold()).toBeNull();
  expect(groups().elsewhere).toContain("bay");
});

test("the panel leaves adding, sign-in details, hiding, removal, providers and cleanup to the accounts screen", async () => {
  const { panel, row } = await openPanel("open");
  await click(row("sun").querySelector("[data-account-toggle]"));
  expect(panel.querySelector("form, input:not([type=checkbox]), textarea, [data-account-remove], [data-account-hide], [data-account-cleanup], [data-claude-provider-editor]")).toBeNull();
});

test("on a phone the project's sheet is the same panel, with the next launch on its own line", async () => {
  const server = projectAccountsFixture("open");
  serve(server.routes);
  let closed = 0;
  const host = await draw(<MobileProjectAccountsSheet project={FIXTURE_PROJECT} engine="claude" onClose={() => { closed += 1; }} />);
  const panel = host.querySelector("[data-project-accounts-panel]")!;
  expect(panel.querySelectorAll("[data-account-row]")).toHaveLength(5);
  await click(panel.querySelector('[data-account-row="sun"] [data-account-choice]'));
  expect(server.control.bound).toEqual(["kite", "moss", "sun"]);
  /* The accounts screen takes the sheet's place, so nothing closes it under that. */
  await click(panel.querySelector('[data-account-row="sky"] [data-account-toggle]'));
  await click(panel.querySelector('[data-account-sign-in="sky"]'));
  expect(closed).toBe(0);
});

test("a reader who may not see the project's accounts is offered nothing", async () => {
  serve({ ...projectAccountsFixture().routes, "/api/account-project-bindings": () => Response.json({ error: "forbidden" }, { status: 403 }) });
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  expect(host.querySelector("[data-project-accounts]")).toBeNull();
});

test("a dropped connection keeps the view it had", async () => {
  const { control, groups, alert } = await openPanel("open");
  const { projectAccountsStore } = await import("./projectAccountsStore");
  globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
  await act(async () => projectAccountsStore(FIXTURE_PROJECT).read());
  expect(alert()).toEqual([]);
  expect(groups().here).toEqual(["kite", "moss"]);
  expect(control.reads).toBe(1);
});

/* Task d7759de2: a removal drops the account's project bindings, so the
   project's view is read again at once; it used to keep naming the account
   until the page reloaded. A fresh reading can move the next launch. */
test.each(["remove", "refreshLimits"] as const)("an account's %s reads the project again and the open panel follows", async (action) => {
  const server = projectAccountsFixture("open");
  serve({
    ...server.routes,
    "/api/accounts/claude": () => { server.control.rows = server.control.rows.filter((row) => row.id !== "kite"); server.control.bound = ["moss"]; return Response.json({ removed: { id: "kite" }, cleanupPending: false, moved: { archive: null, files: 0, bytes: 0 } }); },
    "/api/accounts/claude/limits": () => { server.control.bound = ["moss"]; return Response.json({ account: { id: "moss", limits: { state: "fresh", weekly: { usedPercent: 20, resetsAt: 1_900_000_000 } } } }); },
  });
  let run: ((id: string) => Promise<boolean>) | null = null;
  function Harness() {
    run = useEngineAccounts("claude")[action];
    return <ProjectAccounts project={FIXTURE_PROJECT} />;
  }
  const host = await draw(<Harness />);
  await click(host.querySelector("[data-account-switch-engine] button"));
  expect(host.querySelector("[data-next]")?.getAttribute("data-account-row")).toBe("kite");
  const before = server.control.reads;
  await act(async () => { await run!(action === "remove" ? "kite" : "moss"); });
  await settle();
  expect(server.control.reads).toBeGreaterThan(before);
  expect(host.querySelector("[data-next]")?.getAttribute("data-account-row")).toBe("moss");
});

const NEWER = { id: "newer", label: "Newcomer", health: "ready" as const };
/** The tab has its accounts, then another device adds one; `reopen` opens the panel after it. */
async function accountAddedElsewhere(scenario: ProjectAccountsScenario) {
  const server = projectAccountsFixture(scenario);
  serve(server.routes);
  const host = await draw(<ProjectAccounts project={FIXTURE_PROJECT} />);
  server.control.rows.push(NEWER);
  await click(host.querySelector('[data-account-switch-engine="claude"] button'));
  const box = (id: string) => host.querySelector<HTMLInputElement>(`[data-account-row="${id}"] [data-account-choice]`);
  return { control: server.control, host, box, any: () => host.querySelector<HTMLInputElement>("[data-account-any]") };
}

test("an account added on another device gets its row as the panel opens, and unticking another keeps it", async () => {
  const { control, box } = await accountAddedElsewhere("any");
  expect(box("newer")?.checked).toBe(true);
  await click(box("sun"));
  expect(control.bound).toEqual(["kite", "moss", "snow", "sky", "newer", "bay"]);
  expect(box("newer")?.checked).toBe(true);
});

test("unticking any account keeps an account added on another device", async () => {
  const { control, any, box } = await accountAddedElsewhere("any");
  await click(any());
  expect(control.bound).toEqual(["kite", "moss", "sun", "snow", "sky", "newer", "bay"]);
  expect(box("newer")?.checked).toBe(true);
});

test.each(["any", "open"] as const)("with the panel open on %s, an account the project's view names is read and gets a row", async (scenario) => {
  const { control, row, tick } = await openPanel(scenario);
  const { projectAccountsStore } = await import("./projectAccountsStore");
  control.rows.push(NEWER);
  await act(async () => projectAccountsStore(FIXTURE_PROJECT).read());
  await settle();
  expect(row("newer")).not.toBeNull();
  expect(tick("newer").checked).toBe(scenario === "any");
});

test.each(["row", "any"] as const)("a %s tick over a view that misses a new account is put back, and the next one keeps the account", async (kind) => {
  const { control, tick, any, alert } = await openPanel("any");
  const press = () => click(kind === "row" ? tick("sun") : any());
  control.rows.push(NEWER);
  await press();
  expect(control.bound).toBeNull();
  expect(any()!.checked).toBe(true);
  expect(alert()).toEqual([words("projectAccounts.saveChanged")]);
  expect(tick("newer").checked).toBe(true);
  await press();
  expect(control.bound).toEqual(["kite", "moss", ...(kind === "row" ? [] : ["sun"]), "snow", "sky", "newer", "bay"]);
  expect(alert()).toEqual([]);
});

test("a workspace's list set since the last read puts the tick back and is shown", async () => {
  const { control, panel, tick, any, alert, groups } = await openPanel("any");
  control.workspace = ["kite", "sun"];
  await click(tick("sun"));
  expect(control.seen).toEqual([{ workspace: null, accounts: ["kite", "moss", "sun", "snow", "sky", "bay"] }]);
  expect(control.bound).toBeNull();
  expect(any()).toBeNull();
  expect(tick("sun").checked).toBe(true);
  expect(groups()).toEqual({ here: ["kite", "sun"], elsewhere: ["moss", "snow", "sky"] });
  expect(panel.querySelector("[data-project-accounts-inherited]")?.textContent).toBe(words("projectAccounts.inherited"));
  expect(alert()).toEqual([words("projectAccounts.saveChanged")]);
});

test("a tick waiting behind a save stands on the workspace's list it was made over, not on the one that save answers with", async () => {
  const { control, tick, groups } = await openPanel("open");
  let release = () => {};
  control.hold = new Promise((resolve) => { release = resolve; });
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = await fetched(input, init);
    if (init?.method !== "POST" || control.workspace !== undefined) return answer;
    /* The list is set just after the first save is recorded, and its answer already names it. */
    control.workspace = ["kite", "sky"];
    const view = await (await fetched(String(input) + `?project=${FIXTURE_PROJECT}`)).json();
    return Response.json({ ok: true, changed: true, project: view });
  }) as typeof fetch;
  await click(tick("sun"));
  await click(tick("snow"));
  await act(async () => release());
  await settle();
  expect(control.seen.map((seen) => seen.workspace)).toEqual([null, null]);
  expect(control.bound).toEqual(["kite", "moss", "sun"]);
  expect(groups().here).toEqual(["kite"]);
});
