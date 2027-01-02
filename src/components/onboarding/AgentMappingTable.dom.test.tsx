import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { ENGINE_MODELS } from "@/lib/agent/models";
import { mergeRoleDefinitions } from "@/lib/roles/store";
import type { RoleEngine } from "@/lib/roles/types";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle, typeInto } from "@/test-helpers/onboardingDom";

import type { EngineStatus } from "./AgentMappingTable";

/* The banner's one-press move runs on the rule of the guide's Roles step
   (docs/design/onboarding-v2.md §5); the rule itself, the write and Undo
   against the real store are in `RolesStep.dom.test.tsx`. */

/*
 * The agent mapping's engine choice: three icon-only segments that fit the
 * table's 100 px engine column (the labelled ones measured 229 px and painted
 * the Antigravity mark over the model select), labelled segments in a card,
 * and a sign-in or install action on every row whose engine is not ready.
 * jsdom measures no layout; the geometry itself is asserted in the mapping case of
 * `src/components/kanban/kanbanBoard.browser.test.tsx`.
 */

const dom = installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const { AgentMappingTable, createMappingMemory } = await import("./AgentMappingTable");

const agyModel = ENGINE_MODELS.antigravity[0]!.id;
function catalog(builderEngine: RoleEngine) {
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }));
  return roles.map((role) => role.id === "builder" && builderEngine === "antigravity"
    ? { ...role, config: { engine: "antigravity" as const, model: agyModel, effort: "high", ...(builderCap != null ? { agentMemoryMaxBytes: builderCap } : {}) } }
    : role);
}
let builderEngine: RoleEngine = "claude";
let builderCap: number | null = null;
const routeRoles = () => dom.setRoute((url) => url.includes("/api/roles") ? jsonResponse({ schemaVersion: 2, roles: catalog(builderEngine) }) : undefined);
routeRoles();

const ready: EngineStatus = { connected: true, account: null };
let mounted: { root: Root; host: HTMLDivElement } | null = null;
afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  builderEngine = "claude";
  builderCap = null;
});

async function mount(statuses: { claude: EngineStatus; codex: EngineStatus; antigravity?: EngineStatus }, layout: "table" | "card" = "table", onConnect: (engine: RoleEngine) => void = () => {}): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<AgentMappingTable statuses={statuses} layout={layout} onConnect={onConnect} />));
  await act(async () => { await settle(); });
  return host;
}

const segment = (host: HTMLElement, row: string, engine: RoleEngine) => host.querySelector<HTMLButtonElement>(`[data-mapping-row='${row}'] [data-engine-segment='${engine}']`)!;

test("the table's three engine segments carry a mark and no text, named by their label", async () => {
  const host = await mount({ claude: ready, codex: ready, antigravity: ready });
  const segments = host.querySelectorAll("[data-mapping-row='builder'] [data-engine-segment]");
  expect(Array.from(segments).map((node) => node.getAttribute("data-engine-segment"))).toEqual(["claude", "codex", "antigravity"]);
  for (const node of Array.from(segments)) {
    expect(node.textContent).toBe("");
    expect(node.querySelector("[data-engine-mark]")).not.toBeNull();
  }
  expect(Array.from(segments).map((node) => node.getAttribute("aria-label"))).toEqual(["Claude", "Codex", "Antigravity"]);
  expect(Array.from(segments).map((node) => node.getAttribute("title"))).toEqual(["Claude", "Codex", "Antigravity"]);
  /* Everything ready: no state dot anywhere. */
  expect(host.querySelector("[data-engine-state-dot]")).toBeNull();
});

test("an Antigravity that is not connected shows a state dot and a label that says so", async () => {
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, account: null } });
  const button = segment(host, "builder", "antigravity");
  expect(button.querySelector("[data-engine-state-dot]")).not.toBeNull();
  expect(button.getAttribute("aria-label")).toBe("Antigravity is not connected");
  expect(button.getAttribute("title")).toBe("Antigravity is not connected");
  /* A ready engine in the same row carries none. */
  expect(segment(host, "builder", "claude").querySelector("[data-engine-state-dot]")).toBeNull();
});

test("missing and signed-out engines carry one and the same mark, so colour alone never tells them apart", async () => {
  const host = await mount({ claude: ready, codex: { connected: false, missing: true, account: null }, antigravity: { connected: false, account: null } });
  const missing = segment(host, "builder", "codex").querySelector("[data-engine-state-dot]")!;
  const signedOut = segment(host, "builder", "antigravity").querySelector("[data-engine-state-dot]")!;
  expect(missing.className).toBe(signedOut.className);
  /* The words that tell them apart ride on the labels. */
  expect(segment(host, "builder", "codex").getAttribute("aria-label")).toBe("Codex is not installed");
  expect(segment(host, "builder", "antigravity").getAttribute("aria-label")).toBe("Antigravity is not connected");
});

test("the state dot stands on its own engine's mark in both layouts, and card segments share the tray", async () => {
  for (const layout of ["table", "card"] as const) {
    const host = await mount({ claude: ready, codex: { connected: false, missing: true, account: null }, antigravity: { connected: false, account: null } }, layout);
    for (const engine of ["codex", "antigravity"] as const) {
      const dot = segment(host, "builder", engine).querySelector("[data-engine-state-dot]")!;
      expect(dot.parentElement!.querySelector(`[data-engine-mark=${engine}]`)).not.toBeNull();
      expect(dot.parentElement!.parentElement).toBe(segment(host, "builder", engine));
    }
    if (layout === "card") {
      for (const engine of ["claude", "codex", "antigravity"] as const) expect(segment(host, "builder", engine).className).toContain("flex-1");
    }
  }
});

test("a missing engine reads not installed on its card segment too", async () => {
  const host = await mount({ claude: ready, codex: { connected: false, missing: true, account: null }, antigravity: ready }, "card");
  const codex = segment(host, "builder", "codex");
  expect(codex.getAttribute("aria-label")).toBe("Codex is not installed");
  expect(codex.querySelector("[data-engine-state-dot]")).not.toBeNull();
});

test("a missing engine reads not installed on its segment", async () => {
  const host = await mount({ claude: ready, codex: { connected: false, missing: true, account: null }, antigravity: ready });
  expect(segment(host, "builder", "codex").getAttribute("aria-label")).toBe("Codex is not installed");
});

test("a row on Antigravity signed out offers Sign in, which asks for that engine", async () => {
  builderEngine = "antigravity";
  const asked: RoleEngine[] = [];
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, account: null } }, "table", (engine) => asked.push(engine));
  const row = host.querySelector("[data-mapping-row='builder']")!;
  expect(row.getAttribute("data-mapping-blocked")).toBe("");
  const action = row.querySelector<HTMLButtonElement>("[data-mapping-connect=antigravity]")!;
  expect(action.textContent).toBe("Sign in");
  await act(async () => { action.click(); });
  expect(asked).toEqual(["antigravity"]);
});

test("a row on a missing Antigravity offers How to install", async () => {
  builderEngine = "antigravity";
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, missing: true, account: null } });
  const action = host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")!;
  expect(action.textContent).toBe("How to install");
  expect(host.querySelector("[data-mapping-row='builder']")!.textContent).toContain("Antigravity is not installed");
});

test("a connected engine's rows offer no sign-in action", async () => {
  builderEngine = "antigravity";
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: true, account: null } });
  expect(host.querySelector("[data-mapping-connect]")).toBeNull();
});

test("Claude and Codex rows get the same action when they are the engine that is out", async () => {
  const asked: RoleEngine[] = [];
  const host = await mount({ claude: { connected: false, account: null }, codex: { connected: false, missing: true, account: null }, antigravity: ready }, "table", (engine) => asked.push(engine));
  /* Shipped rows sit on both engines; the first row on Claude carries Claude's action. */
  const claudeAction = host.querySelector<HTMLButtonElement>("[data-mapping-connect=claude]");
  expect(claudeAction?.textContent).toBe("Sign in");
  const codexRow = Array.from(host.querySelectorAll("[data-mapping-row]")).find((row) => row.querySelector("[data-mapping-connect=codex]"));
  expect(codexRow?.querySelector("[data-mapping-connect=codex]")?.textContent).toBe("How to install");
  await act(async () => { claudeAction!.click(); });
  expect(asked).toEqual(["claude"]);
});

test("the phone card keeps the engine names on its segments and the same action under them", async () => {
  builderEngine = "antigravity";
  const asked: RoleEngine[] = [];
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, account: null } }, "card", (engine) => asked.push(engine));
  const labels = Array.from(host.querySelectorAll("[data-mapping-row='builder'] [data-engine-segment]")).map((node) => node.textContent);
  expect(labels).toEqual(["Claude", "Codex", "Antigravity"]);
  /* A touch screen never shows a title: the state is a visible mark and part of the accessible name. */
  const unready = segment(host, "builder", "antigravity");
  expect(unready.querySelector("[data-engine-state-dot]")).not.toBeNull();
  expect(unready.getAttribute("aria-label")).toBe("Antigravity is not connected");
  expect(segment(host, "builder", "claude").querySelector("[data-engine-state-dot]")).toBeNull();
  expect(segment(host, "builder", "claude").getAttribute("aria-label")).toBe("Claude");
  const action = host.querySelector<HTMLButtonElement>("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")!;
  await act(async () => { action.click(); });
  expect(asked).toEqual(["antigravity"]);
});

test("with Antigravity alone the banner offers no move: a role never lands on Gemini from the accounts, and the way to connect each engine stays on its rows", async () => {
  routeRoles();
  const asked: RoleEngine[] = [];
  const out: EngineStatus = { connected: false, account: null };
  const host = await mount({ claude: out, codex: out, antigravity: ready }, "table", (engine) => asked.push(engine));
  /* An engine is signed in, so the table does not say to connect one first, and it offers nothing to move. */
  expect(host.textContent).not.toContain("Connect an engine first.");
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-move]")).toBeNull();
  const claudeAction = host.querySelector<HTMLButtonElement>("[data-mapping-connect=claude]")!;
  await act(async () => { claudeAction.click(); });
  expect(asked).toEqual(["claude"]);
  expect(dom.calls.filter((call) => call.method === "PUT")).toEqual([]);
});

test("the banner's move between Claude and Codex writes at once, with no confirmation and no Antigravity row", async () => {
  routeRoles();
  const host = await mount({ claude: ready, codex: absent, antigravity: ready });
  const banner = host.querySelector("[data-mapping-banner]")!;
  expect(banner.querySelector("[data-mapping-move]")!.textContent).toBe("Move them to Claude");
  await act(async () => { (banner.querySelector("[data-mapping-move]") as HTMLElement).click(); await settle(); });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  const write = dom.calls.find((call) => call.method === "PUT")!.body as { confirmAntigravity?: unknown; overrides: Record<string, { config?: { engine: string }; variants?: Record<string, { engine: string }> }> };
  expect(write.confirmAntigravity).toBeUndefined();
  const engines = Object.values(write.overrides).flatMap((entry) => [...(entry.config ? [entry.config.engine] : []), ...Object.values(entry.variants ?? {}).map((config) => config.engine)]);
  expect(engines.length).toBeGreaterThan(0);
  expect(engines.every((engine) => engine === "claude")).toBe(true);
});

/* The operator's incident (2026-12-09): a builder row became Antigravity with nobody asking for it. */
test("a stale quota reading on an engine the move leaves or lands on withholds the banner; a current one offers it", async () => {
  routeRoles();
  for (const [name, statuses, offered] of [
    ["current", { claude: ready, codex: absent }, true],
    ["landing engine stale", { claude: { connected: true, stale: true, account: null }, codex: absent }, false],
    ["leaving engine stale", { claude: ready, codex: { connected: false, stale: true, account: null } }, false],
  ] as const) {
    const host = await mount(statuses);
    expect(`${name}: ${host.querySelector("[data-mapping-banner]") !== null}`).toBe(`${name}: ${offered}`);
    expect(host.querySelector("[data-mapping-move]") !== null).toBe(offered);
    await act(async () => mounted!.root.unmount());
    mounted!.host.remove();
    mounted = null;
  }
});

test("choosing Antigravity for a row asks first, naming the row and Gemini, and writes nothing until the person confirms", async () => {
  routeRoles();
  const host = await mount({ claude: ready, codex: ready, antigravity: ready });
  await act(async () => { segment(host, "builder", "antigravity").click(); await settle(); });
  const confirm = host.querySelector("[data-mapping-agy-confirm]")!;
  expect(confirm.getAttribute("role")).toBe("alertdialog");
  expect(confirm.textContent).toContain("Antigravity (Gemini)");
  expect(confirm.querySelector("[data-mapping-agy-rows]")!.textContent).toStartWith("Roles: ");
  expect(Array.from(confirm.querySelectorAll("button")).map((button) => button.textContent)).toEqual(["Move to Gemini", "Keep as is"]);
  /* Keep as is takes the focus, so a stray Enter confirms nothing. */
  expect(document.activeElement).toBe(confirm.querySelector("[data-mapping-agy-no]"));
  expect(dom.calls.filter((call) => call.method === "PUT")).toEqual([]);

  await act(async () => { (confirm.querySelector("[data-mapping-agy-no]") as HTMLElement).click(); await settle(); });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  expect(dom.calls.filter((call) => call.method === "PUT")).toEqual([]);
  expect(segment(host, "builder", "antigravity").getAttribute("aria-checked")).toBe("false");

  await act(async () => { segment(host, "builder", "antigravity").click(); await settle(); });
  await act(async () => { (host.querySelector("[data-mapping-agy-yes]") as HTMLElement).click(); await settle(); });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  const puts = dom.calls.filter((call) => call.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0]!.body).toMatchObject({ confirmAntigravity: ["builder"], overrides: { builder: { config: { engine: "antigravity" } } } });
});

test("an effort change on a row already on Antigravity, and leaving it, need no confirmation", async () => {
  builderEngine = "antigravity";
  routeRoles();
  const host = await mount({ claude: ready, codex: ready, antigravity: ready });
  /* The row is on Antigravity already: its effort writes at once, with nothing to confirm. */
  const effort = host.querySelectorAll<HTMLSelectElement>("[data-mapping-row='builder'] select")[1]!;
  const next = Array.from(effort.options).map((option) => option.value).find((value) => value !== effort.value)!;
  await act(async () => { effort.value = next; effort.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  expect((dom.calls.find((call) => call.method === "PUT")!.body as { confirmAntigravity?: unknown }).confirmAntigravity).toBeUndefined();
  /* Leaving Antigravity needs nothing either. */
  await act(async () => { segment(host, "builder", "claude").click(); await settle(); });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(2);
});

test("with no engine signed in the table offers no move and says to connect one first", async () => {
  routeRoles();
  const out: EngineStatus = { connected: false, account: null };
  const host = await mount({ claude: out, codex: out, antigravity: out });
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.textContent).toContain("Connect an engine first. The table shows the shipped defaults.");
});

test("with Claude and Codex signed in a row pointed at a signed-out Antigravity is offered back to its shipped engine, named alone", async () => {
  builderEngine = "antigravity";
  routeRoles();
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, account: null } });
  const banner = host.querySelector("[data-mapping-banner]")!;
  expect(banner.querySelector("p")!.textContent).toBe("1 role runs on Antigravity, which is not connected. A stage on it will be refused at launch.");
  const shippedEngine = catalog("claude").find((role) => role.id === "builder")!.config.engine;
  expect(banner.querySelector("[data-mapping-move]")!.textContent).toBe(`Move them to ${shippedEngine === "codex" ? "Codex" : "Claude"}`);
  await act(async () => { (banner.querySelector("[data-mapping-move]") as HTMLElement).click(); await settle(); });
  /* Back on its shipped runtime is a reset of the row. */
  expect(dom.calls.find((call) => call.method === "PUT")!.body).toEqual({ overrides: { builder: { config: null } } });
});

test("a capped row offered back to its shipped engine is written with its memory cap, never as a reset", async () => {
  builderEngine = "antigravity";
  builderCap = 6 * 2 ** 30;
  routeRoles();
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, account: null } });
  await act(async () => { (host.querySelector("[data-mapping-banner] [data-mapping-move]") as HTMLElement).click(); await settle(); });
  const shipped = catalog("claude").find((role) => role.id === "builder")!.config;
  expect(dom.calls.find((call) => call.method === "PUT")!.body).toEqual({ overrides: { builder: { config: { ...shipped, agentMemoryMaxBytes: builderCap } } } });
});

/*
 * Three states per engine (the operator's false «Codex is not connected», 2026-12-02): connected, not connected after a
 * read that answered, and not known yet while the read is out, after it failed, or when it never answered. Shipped
 * roles run on Codex, so a Codex that is not known yet is the case the operator met.
 */
const loading: EngineStatus = { connected: false, unknown: "loading", account: null };
const failedRead: EngineStatus = { connected: false, unknown: "failed", account: null };
const absent: EngineStatus = { connected: false, account: null };
const onCodex = () => catalog("claude").filter((role) => role.config.engine === "codex").length;

async function rerender(statuses: { claude: EngineStatus; codex: EngineStatus; antigravity?: EngineStatus }, onRetry?: () => void) {
  await act(async () => mounted!.root.render(<AgentMappingTable statuses={statuses} layout="table" onConnect={() => {}} onRetry={onRetry} />));
  await act(async () => { await settle(); });
}

const nothingBlamed = (host: HTMLElement) => {
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-neither]")).toBeNull();
  expect(host.querySelector("[data-mapping-blocked]")).toBeNull();
  expect(host.querySelector("[data-mapping-connect]")).toBeNull();
  expect(host.querySelector("[data-engine-state-dot]")).toBeNull();
  expect(host.textContent).not.toContain("is not connected");
};

test("while the accounts read is out an engine is not known: one neutral line, no banner, no warning, and the table still writes", async () => {
  expect(onCodex()).toBeGreaterThan(0);
  routeRoles();
  const host = await mount({ claude: ready, codex: loading, antigravity: loading });
  nothingBlamed(host);
  const line = host.querySelector("[data-mapping-accounts]")!;
  expect(line.getAttribute("data-mapping-accounts")).toBe("loading");
  expect(line.textContent).toBe("Checking which accounts are signed in…");
  /* The Codex segment reads as its name, not as blocked. */
  expect(segment(host, "reviewer", "codex").getAttribute("aria-label")).toBe("Codex");
  /* The table stays usable: a change of effort writes at once. */
  const effort = host.querySelectorAll<HTMLSelectElement>("[data-mapping-row='reviewer'] select")[1]!;
  const next = Array.from(effort.options).map((option) => option.value).find((value) => value !== effort.value)!;
  await act(async () => { effort.value = next; effort.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(1);
});

test("a failed read says so in one line with a retry, blames no engine, and moves nothing", async () => {
  routeRoles();
  let retried = 0;
  const host = await mount({ claude: ready, codex: failedRead, antigravity: absent });
  await rerender({ claude: ready, codex: failedRead, antigravity: absent }, () => { retried += 1; });
  const line = host.querySelector("[data-mapping-accounts]")!;
  expect(line.getAttribute("data-mapping-accounts")).toBe("failed");
  expect(line.textContent).toBe("Couldn't read the accounts, so sign-in is not known yet.Try again");
  expect(host.querySelectorAll("[data-mapping-accounts]")).toHaveLength(1);
  /* No Codex row is blamed, and no banner offers to move them; Antigravity, confirmed absent, still names itself. */
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-blocked]")).toBeNull();
  expect(segment(host, "reviewer", "codex").querySelector("[data-engine-state-dot]")).toBeNull();
  expect(segment(host, "reviewer", "antigravity").querySelector("[data-engine-state-dot]")).not.toBeNull();
  await act(async () => { (line.querySelector("[data-mapping-accounts-retry]") as HTMLElement).click(); });
  expect(retried).toBe(1);
});

test("as the answers change, only a confirmed absence warns and offers the move; an answer that goes back to unknown takes them away", async () => {
  routeRoles();
  const host = await mount({ claude: ready, codex: loading, antigravity: absent });
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  /* The read answered: Codex has no signed-in account. */
  await rerender({ claude: ready, codex: absent, antigravity: absent });
  const banner = host.querySelector("[data-mapping-banner]")!;
  expect(banner.querySelector("p")!.textContent).toContain(`${onCodex()} roles run on Codex, which is not connected.`);
  expect(host.querySelector("[data-mapping-row='reviewer']")!.getAttribute("data-mapping-blocked")).toBe("");
  expect(host.querySelector("[data-mapping-accounts]")).toBeNull();
  /* A later read failed: nothing is known of Codex again, and the warnings go with it. */
  await rerender({ claude: ready, codex: failedRead, antigravity: absent });
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-row='reviewer']")!.getAttribute("data-mapping-blocked")).toBeNull();
  /* And a read that finds Codex signed in clears everything. */
  await rerender({ claude: ready, codex: ready, antigravity: absent });
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-accounts]")).toBeNull();
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
});

test("with nothing known yet the table does not say to connect an engine first", async () => {
  routeRoles();
  const host = await mount({ claude: loading, codex: loading, antigravity: loading });
  nothingBlamed(host);
  await rerender({ claude: absent, codex: failedRead, antigravity: absent });
  expect(host.querySelector("[data-mapping-neither]")).toBeNull();
  await rerender({ claude: absent, codex: absent, antigravity: absent });
  expect(host.querySelector("[data-mapping-neither]")).not.toBeNull();
});

/* The press re-checks the state at its moment. React keeps the handler a render drew; a press that reaches it after
   the accounts went back to loading (a read restarted, a store reset) must write nothing. */
test("Move pressed after the state went back to not known writes nothing; pressed on a confirmed absence it writes", async () => {
  routeRoles();
  const host = await mount({ claude: ready, codex: absent, antigravity: absent });
  const move = host.querySelector<HTMLButtonElement>("[data-mapping-banner] [data-mapping-move]")!;
  const propsKey = Object.keys(move).find((key) => key.startsWith("__reactProps"))!;
  const drawn = (move as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick;
  await rerender({ claude: ready, codex: loading, antigravity: absent });
  expect(host.querySelector("[data-mapping-move]")).toBeNull();
  await act(async () => { drawn(); await settle(); });
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
  /* The same press once the absence is confirmed again writes the move. */
  await rerender({ claude: ready, codex: absent, antigravity: absent });
  await act(async () => { (host.querySelector("[data-mapping-move]") as HTMLElement).click(); await settle(); });
  const writes = dom.calls.filter((call) => call.method === "PUT");
  expect(writes).toHaveLength(1);
  const overrides = (writes[0]!.body as { overrides: Record<string, { config?: { engine: string } | null }> }).overrides;
  expect(Object.values(overrides).every((entry) => entry.config === undefined || entry.config === null || entry.config.engine === "claude")).toBe(true);
});

/* The builder put on Antigravity, which is signed out, with Claude signed in and Codex still being read: its shipped
   engine is Codex, so a move written now would take it to Claude although the answer may send it home. */
test("a row on an absent engine is offered no move while the engine it ships on is not known, and goes there once it answers", async () => {
  builderEngine = "antigravity";
  const roles = catalog("antigravity");
  const shipped = roles.find((role) => role.id === "builder")!.shipped!.config;
  expect(shipped.engine).toBe("codex");
  routeRoles();
  const host = await mount({ claude: ready, codex: loading, antigravity: absent });
  expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  expect(host.querySelector("[data-mapping-move]")).toBeNull();
  /* The absence itself is confirmed, so the row still says it and offers Sign in. */
  expect(host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")).not.toBeNull();
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
  await rerender({ claude: ready, codex: ready, antigravity: absent });
  const move = host.querySelector<HTMLButtonElement>("[data-mapping-banner] [data-mapping-move]")!;
  expect(move.textContent).toBe("Move them to Codex");
  /* The press that was drawn for this state, reaching the table after the read went out again, writes nothing. */
  const propsKey = Object.keys(move).find((key) => key.startsWith("__reactProps"))!;
  const drawn = (move as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick;
  await rerender({ claude: ready, codex: loading, antigravity: absent });
  await act(async () => { drawn(); await settle(); });
  expect(dom.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
  await rerender({ claude: ready, codex: ready, antigravity: absent });
  await act(async () => { (host.querySelector("[data-mapping-move]") as HTMLElement).click(); await settle(); });
  const writes = dom.calls.filter((call) => call.method === "PUT");
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body).toEqual({ overrides: { builder: { config: null } } });
});

test("an engine with no recorded sign-in is not known: no line about a read, no warning and no move", async () => {
  builderEngine = "antigravity";
  routeRoles();
  const host = await mount({ claude: ready, codex: ready, antigravity: { connected: false, unknown: "unrecorded", account: null } });
  nothingBlamed(host);
  expect(host.querySelector("[data-mapping-accounts]")).toBeNull();
  expect(segment(host, "builder", "antigravity").getAttribute("aria-label")).toBe("Antigravity");
});

/* The view a surface keeps while the table is off screen: the rows are there on the first paint, and the read made on
   return does not undo a change made before it answered. */
test("a table that returns draws its kept view at once, and an edit outlives a slower re-read", async () => {
  routeRoles();
  const memory = createMappingMemory();
  const host = document.createElement("div");
  document.body.append(host);
  let root = createRoot(host);
  mounted = { root, host };
  const draw = async () => { await act(async () => root.render(<AgentMappingTable statuses={{ claude: ready, codex: ready }} layout="table" onConnect={() => {}} memory={memory} />)); };
  await draw();
  await act(async () => { await settle(); });
  await act(async () => { (host.querySelector("[data-mapping-group='rare'] button[aria-expanded]") as HTMLElement).click(); });
  const rows = host.querySelectorAll("[data-mapping-row]").length;
  await act(async () => root.unmount());
  let land!: () => void;
  const stale = catalog("claude");
  dom.setRoute((url, init) => {
    if (!url.includes("/api/roles")) return undefined;
    if (init?.method !== "PUT") return new Promise<Response>((resolve) => { land = () => resolve(jsonResponse({ schemaVersion: 2, roles: stale })); });
    const body = JSON.parse(String(init.body)) as { overrides: { reviewer: { config: unknown } } };
    return jsonResponse({ schemaVersion: 2, roles: stale.map((role) => (role.id === "reviewer" ? { ...role, config: body.overrides.reviewer.config } : role)) });
  });
  root = createRoot(host);
  mounted = { root, host };
  await draw();
  expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(rows);
  const effort = () => host.querySelectorAll<HTMLSelectElement>("[data-mapping-row='reviewer'] select")[1]!;
  const next = Array.from(effort().options).map((option) => option.value).find((value) => value !== effort().value)!;
  await act(async () => { effort().value = next; effort().dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  await act(async () => { land(); await settle(); });
  expect(effort().value).toBe(next);
});

/* An answer that finds every engine signed in must move nothing: the line's place stays once the table has drawn it. */
test("the accounts line keeps its place once the answer ends it; a table that never waited has none", async () => {
  routeRoles();
  const host = await mount({ claude: ready, codex: loading });
  const line = host.querySelector("[data-mapping-accounts-line]")!;
  expect(line.getAttribute("data-mapping-accounts")).toBe("loading");
  await rerender({ claude: ready, codex: ready, antigravity: ready });
  expect(host.querySelector("[data-mapping-accounts-line]")).toBe(line);
  expect(line.getAttribute("data-mapping-accounts")).toBeNull();
  expect(line.textContent!.trim()).toBe("");
  /* A warning that arrives stands in the line's place. */
  await rerender({ claude: ready, codex: absent, antigravity: ready });
  expect(host.querySelector("[data-mapping-banner]")).not.toBeNull();
  expect(host.querySelector("[data-mapping-accounts-line]")).toBeNull();
  await act(async () => mounted!.root.unmount());
  mounted!.host.remove();
  const settled = await mount({ claude: ready, codex: ready, antigravity: ready });
  expect(settled.querySelector("[data-mapping-accounts-line]")).toBeNull();
});

test("a table that returns keeps the accounts line's place it left with", async () => {
  routeRoles();
  const memory = createMappingMemory();
  const host = document.createElement("div");
  document.body.append(host);
  let root = createRoot(host);
  mounted = { root, host };
  const draw = async (codex: EngineStatus) => { await act(async () => root.render(<AgentMappingTable statuses={{ claude: ready, codex }} layout="table" onConnect={() => {}} memory={memory} />)); await act(async () => { await settle(); }); };
  await draw(loading);
  await draw(ready);
  await act(async () => root.unmount());
  root = createRoot(host);
  mounted = { root, host };
  await draw(ready);
  expect(host.querySelector("[data-mapping-accounts-line]")).not.toBeNull();
  expect(host.querySelector("[data-mapping-accounts]")).toBeNull();
});

/* The operator's case: signed-in accounts whose limits are a stale reading at 99–100 % used. A reading that may be
   from before a reset draws nothing on the rows; a current one does. */
test("a stale or aged limits reading draws no headroom on any row; a current one stands beside the cost chip", async () => {
  routeRoles();
  const clock = Date.parse("2026-12-02T09:00:00Z");
  setSystemTime(new Date(clock));
  try {
    const reading = (freshness: "fresh" | "stale", minutesAgo: number): EngineStatus => ({ connected: true, account: {
      id: "main", label: "Main", authPresent: true, loginPending: false, loginState: "idle", deviceAuth: null,
      limits: { freshness, checkedAt: new Date(clock - minutesAgo * 60_000).toISOString(),
        session: { usedPercent: 100, resetsAt: clock / 1000 + 3_600, windowMinutes: 300 },
        weekly: { usedPercent: 99, resetsAt: clock / 1000 + 86_400, windowMinutes: 10_080 } },
    } });
    for (const layout of ["table", "card"] as const) {
      for (const [name, status, shown] of [["stale", reading("stale", 3), false], ["aged", reading("fresh", 21), false], ["current", reading("fresh", 3), true]] as const) {
        const host = await mount({ claude: status, codex: status }, layout);
        const lines = host.querySelectorAll("[data-mapping-headroom]");
        expect(`${layout} ${name}: ${lines.length > 0}`).toBe(`${layout} ${name}: ${shown}`);
        if (shown) {
          expect(lines).toHaveLength(host.querySelectorAll("[data-mapping-row]").length);
          /* A card holds it on the chip's own line, so it adds no height when it lands. */
          if (layout === "card") expect(host.querySelectorAll("[data-mapping-cost-line] [data-mapping-headroom]")).toHaveLength(lines.length);
        } else expect(host.querySelectorAll("[data-mapping-row] .text-danger")).toHaveLength(host.querySelectorAll("[data-cost-class='very-heavy']").length);
        await act(async () => mounted!.root.unmount());
        mounted!.host.remove();
        mounted = null;
      }
    }
  } finally { setSystemTime(); }
});

/* One project's table: its own rows over the machine's, written with the project's key. */
test("a project's own row says so, names what all projects run, keeps its last day across an edit, and clears", async () => {
  type Row = { engine: RoleEngine; model: string; effort: string };
  const rows: Record<string, Row & { until: string | null }> = {};
  const machine: Row = { engine: "claude", model: "opus", effort: "high" };
  const answer = () => jsonResponse({ schemaVersion: 2, project: "atlas", projectRows: rows, resets: [], roles: catalog("claude").map((shipped) => {
    const role = shipped.id === "builder" ? { ...shipped, config: machine, shipped: { config: machine } } : shipped;
    const own = rows[role.id];
    return own ? { ...role, config: { engine: own.engine, model: own.model, effort: own.effort } } : role;
  }) });
  dom.setRoute((url, init) => {
    if (!url.includes("/api/roles")) return undefined;
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { until?: string | null; overrides: Record<string, { config: Row | null }> };
      for (const [id, { config }] of Object.entries(body.overrides)) if (config) rows[id] = { ...config, until: body.until ?? null }; else delete rows[id];
    }
    return answer();
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<AgentMappingTable project="atlas" statuses={{ claude: { connected: false, account: null }, codex: ready }} layout="table" onConnect={() => {}} />));
  await act(async () => { await settle(); });
  expect(dom.calls[0]!.url).toContain("project=atlas");
  /* Nothing is the project's own yet, and the move for a signed-out engine belongs to the machine's table. */
  expect(host.querySelector("[data-mapping-own], [data-mapping-banner], [data-mapping-reset]")).toBeNull();

  const puts = () => dom.calls.filter((call) => call.method === "PUT").map((call) => call.body as { project: string; until?: string | null; overrides: Record<string, { config: Row | null }> });
  await act(async () => { segment(host, "builder", "codex").click(); await settle(); });
  expect(puts()).toMatchObject([{ project: "atlas", until: null, overrides: { builder: { config: { engine: "codex" } } } }]);
  const own = () => host.querySelector("[data-mapping-own='builder']");
  expect(own()!.textContent).toContain("Opus");
  expect(host.querySelectorAll("[data-mapping-own]")).toHaveLength(1);

  const day = () => host.querySelector<HTMLInputElement>("[data-mapping-until='builder']")!;
  const type = async (value: string) => { await act(async () => { typeInto(day(), value); await settle(); }); };
  /* A year still being typed reads as a day long gone, and writes nothing. */
  await type("0002-01-31");
  expect(puts()).toHaveLength(1);
  await type("2099-01-31");
  expect(puts()).toHaveLength(2);
  /* The row holds through that whole day, here. */
  expect(puts()[1]!.until).toBe(new Date(2099, 1, 1).toISOString());
  await act(async () => { day().dispatchEvent(new Event("focusout", { bubbles: true })); await settle(); });
  expect(day().value).toBe("2099-01-31");

  const effort = host.querySelectorAll<HTMLSelectElement>("[data-mapping-row='builder'] select")[1]!;
  await act(async () => { effort.value = "low"; effort.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  expect(puts()[2]).toMatchObject({ until: puts()[1]!.until, overrides: { builder: { config: { effort: "low" } } } });

  await act(async () => { (host.querySelector("[data-mapping-clear='builder']") as HTMLElement).click(); await settle(); });
  expect(puts()[3]).toEqual({ project: "atlas", overrides: { builder: { config: null } } });
  expect(own()).toBeNull();
  expect(segment(host, "builder", "claude").getAttribute("aria-checked")).toBe("true");
});

test("a row stored in persistent mode shows its ordinary effort, offers no mode and takes another effort", async () => {
  const astra = { engine: "codex" as const, model: "gpt-6.3-astra", effort: "persistent" };
  const roles = catalog("claude").map((role) => role.id === "builder" ? { ...role, config: astra, variants: { ...role.variants, frontend: astra } } : role);
  dom.setRoute((url) => url.includes("/api/roles") ? jsonResponse({ schemaVersion: 2, roles }) : undefined);
  try {
    for (const layout of ["table", "card"] as const) {
      const host = await mount({ claude: ready, codex: ready }, layout);
      for (const row of ["builder", "builder:frontend"]) {
        const effort = [...host.querySelectorAll<HTMLSelectElement>(`[data-mapping-row='${row}'] select`)].at(-1)!;
        expect(effort.value).toBe("high");
        expect([...effort.options].map((option) => option.value)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
      }
      expect(host.textContent).not.toContain("persistent");
      const effort = [...host.querySelectorAll<HTMLSelectElement>("[data-mapping-row='builder'] select")].at(-1)!;
      const sent = dom.calls.length;
      await act(async () => { effort.value = "medium"; effort.dispatchEvent(new window.Event("change", { bubbles: true })); await settle(); });
      expect(dom.calls.slice(sent).find((call) => call.method === "PUT")!.body).toMatchObject({ overrides: { builder: { config: { ...astra, effort: "medium" } } } });
      expect(dom.calls.slice(sent).some((call) => call.url.includes("/codex/models"))).toBeFalse();
    }
  } finally { routeRoles(); }
});
