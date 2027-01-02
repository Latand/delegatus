import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { act, useState, type MutableRefObject } from "react";
import type { Root } from "react-dom/client";

import { translate } from "@/lib/i18n";
import { equivalentConfig } from "@/lib/roles/equivalents";
import { lockedEngine } from "@/lib/roles/locks";
import type { RoleConfig, RoleEngine } from "@/lib/roles/types";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";

import type { EngineStatus, MappingCatalogItem, RowKey } from "./AgentMappingTable";
import type { RolesSession } from "./RolesStep";

/*
 * The guide's Roles step (docs/design/onboarding-v2.md §5, §12.5). The step and
 * the table that opens later from the menu both talk to the real `/api/roles`
 * handlers over a private state directory, so what Continue writes and what
 * Undo restores are read back from the store itself. jsdom measures no layout:
 * a role's name and controls on one line on a desktop and the 44 px targets of
 * a phone are asserted in the guide block of `src/components/kanban/kanbanBoard.browser.test.tsx`.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-roles-step-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const dom = installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const route = await import("@/app/api/roles/route");
const { AgentMappingTable, accountsMove, configOf, handOffMoveReceipt, MAPPING_GROUPS, rowId, sameRuntime, shippedOf } = await import("./AgentMappingTable");
const { EMPTY_ROLES_SESSION, RolesStep, rolesLead, rolesView } = await import("./RolesStep");

type Catalog = { revision: string; roles: MappingCatalogItem[] };
const ALL_ROWS: RowKey[] = MAPPING_GROUPS.flatMap((group) => [...group.rows]);
/* The rows the step lists at once, and the ones it keeps under "More": a role's variants and the rarely used roles. */
const MAIN = ["builder", "reviewer", "verifier", "architect", "visual-critic", "orchestrator"];
const MORE = ALL_ROWS.map((row) => row.variant ? `${row.roleId}:${row.variant}` : row.roleId).filter((id) => !MAIN.includes(id));
const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);

/** The real handlers, called as the page calls them. */
const serverGet = () => route.GET(new NextRequest("http://127.0.0.1:8898/api/roles"));
const serverPut = (body: unknown) => route.PUT(new NextRequest("http://127.0.0.1:8898/api/roles", {
  method: "PUT", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify(body),
}));
const serverCatalog = async () => (await (await serverGet()).json()) as Catalog;
/** Every row's runtime as the store holds it now. */
const storedRows = async () => { const { roles } = await serverCatalog(); return Object.fromEntries(ALL_ROWS.map((row) => [rowId(row), configOf(roles, row)])); };

/* A case may answer one write itself (a refusal, a held answer); every other request reaches the real handlers. */
let interceptPut: ((body: unknown) => Promise<Response> | Response) | null = null;
const puts = () => dom.calls.filter((call) => call.method === "PUT" && call.url.includes("/api/roles"));

beforeEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.mkdirSync(sandbox, { recursive: true });
  interceptPut = null;
  handOffMoveReceipt(null);
  dom.setRoute((url, init) => {
    if (!url.includes("/api/roles")) return undefined;
    if (init?.method !== "PUT") return serverGet();
    const body: unknown = JSON.parse(String(init.body));
    if (interceptPut) { const answer = interceptPut; interceptPut = null; return answer(body); }
    return serverPut(body);
  });
});

const on: EngineStatus = { connected: true, account: null };
const off: EngineStatus = { connected: false, account: null };
const accounts = (claude: boolean, codex: boolean, antigravity: boolean): Record<RoleEngine, EngineStatus> => ({ claude: claude ? on : off, codex: codex ? on : off, antigravity: antigravity ? on : off });

type Api = { action: MutableRefObject<(() => Promise<boolean>) | null>; ready: boolean[]; saving: boolean[] };
function Harness({ statuses, settled, phone, shown, api }: { statuses: Record<RoleEngine, EngineStatus>; settled: boolean; phone: boolean; shown: boolean; api: Api }) {
  /* The guide keeps the step's session while it is open, so the step finds it again after Back. */
  const [session, setSession] = useState<RolesSession>(EMPTY_ROLES_SESSION);
  const [handlers] = useState(() => ({ ready: (value: boolean) => { api.ready.push(value); }, saving: (value: boolean) => { api.saving.push(value); } }));
  return (
    <>
      {/* What the guide holds for the step, for the cases to read: the rows picked by hand and the rows whose earlier runtime is kept. */}
      <output data-session-edits={Object.keys(session.edits).sort().join(",")} data-session-before={Object.keys(session.before).sort().join(",")} hidden />
      {shown ? <RolesStep statuses={statuses} settled={settled} phone={phone} session={session} onSession={setSession} actionRef={api.action} onReady={handlers.ready} onSaving={handlers.saving} /> : null}
    </>
  );
}

let mounted: { root: Root; host: HTMLDivElement }[] = [];
afterEach(async () => {
  for (const { root, host } of mounted) { await act(async () => root.unmount()); host.remove(); }
  mounted = [];
});

async function mountStep(statuses: Record<RoleEngine, EngineStatus>, options: { settled?: boolean; phone?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  const api: Api = { action: { current: null }, ready: [], saving: [] };
  const props = { statuses, settled: options.settled ?? true, phone: options.phone ?? false, shown: true };
  const render = async (next: Partial<typeof props> = {}) => {
    Object.assign(props, next);
    await act(async () => root.render(<Harness {...props} api={api} />));
    await act(async () => { await settle(); });
  };
  await render();
  /** The footer's Continue, as the guide presses it. */
  const press = async () => { let kept = false; await act(async () => { kept = await api.action.current!(); await settle(); }); return kept; };
  /** The rows the guide keeps for the step: `edits` picked by hand, `before` written with their earlier runtime kept. */
  const session = (part: "edits" | "before") => (host.querySelector("output")!.getAttribute(`data-session-${part}`) ?? "").split(",").filter(Boolean);
  return { host, api, render, press, session };
}

async function mountTable(statuses: Record<RoleEngine, EngineStatus>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => root.render(<AgentMappingTable statuses={statuses} layout="table" onConnect={() => {}} />));
  await act(async () => { await settle(); });
  return host;
}

const click = async (node: Element | null) => { await act(async () => { (node as HTMLElement).click(); await settle(); }); };
const text = (node: Element | null) => (node?.textContent ?? "").replaceAll(" ", " ");
const openMore = (host: HTMLElement) => click(host.querySelector("[data-roles-more-toggle]"));
const shownRows = (host: HTMLElement) => Array.from(host.querySelectorAll("[data-roles-row]")).map((row) => row.getAttribute("data-roles-row"));
const rowOf = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-roles-row='${id}']`)!;
/** The rows a request body names, as row ids. */
const rowsOf = (body: unknown) => Object.entries((body as { overrides: Record<string, { config?: unknown; variants?: Record<string, unknown> }> }).overrides)
  .flatMap(([id, entry]) => [...("config" in entry ? [id] : []), ...Object.keys(entry.variants ?? {}).map((variant) => `${id}:${variant}`)]).sort();

/* ------- the rule (section 5), counted from the role catalogue ------- */

test("the rule over the accounts: the five rows of the design's table, with the counts taken from the role catalogue", async () => {
  const { roles } = await serverCatalog();
  const shipped = (row: RowKey) => shippedOf(roles, row)!;
  const on = (engine: RoleEngine) => ALL_ROWS.filter((row) => shipped(row).engine === engine);
  const locked = (engine: RoleEngine) => ALL_ROWS.filter((row) => lockedEngine(row.roleId) === engine);
  const ids = (rows: readonly RowKey[]) => rows.map(rowId).sort();
  /* The catalogue has rows on both engines, a role locked to Claude, and the orchestrator on Claude: every branch of the rule is exercised. */
  expect(on("claude").length).toBeGreaterThan(0);
  expect(on("codex").length).toBeGreaterThan(0);
  expect(ids(locked("claude"))).toEqual(["visual-critic"]);
  expect(shipped({ roleId: "orchestrator" }).engine).toBe("claude");

  /* Claude and Codex, with or without Antigravity: every row on its shipped runtime. */
  for (const antigravity of [false, true]) {
    const move = accountsMove(roles, accounts(true, true, antigravity));
    expect(move.count).toBe(0);
    expect(move.waiting).toEqual([]);
  }

  /* Claude only: the Codex rows move to their Claude equivalents. */
  const claudeOnly = accountsMove(roles, accounts(true, false, false));
  expect(ids(claudeOnly.rows)).toEqual(ids(on("codex")));
  expect(claudeOnly.count).toBe(on("codex").length);
  expect(claudeOnly.from).toEqual(["codex"]);
  expect(claudeOnly.to).toEqual(["claude"]);
  expect(claudeOnly.waiting).toEqual([]);
  for (const change of claudeOnly.changes) expect(change.config).toEqual(equivalentConfig(shipped(change.row), "claude", change.row));

  /* Codex only: every Claude row moves but the one locked to Claude, which stays and waits; the orchestrator's own row moves too. */
  const codexOnly = accountsMove(roles, accounts(false, true, false));
  const claudeFree = on("claude").filter((row) => lockedEngine(row.roleId) !== "claude");
  expect(ids(codexOnly.rows)).toEqual(ids(claudeFree));
  expect(codexOnly.count).toBe(on("claude").length - 1);
  expect(ids(codexOnly.rows)).toContain("orchestrator");
  expect(codexOnly.waiting).toEqual([{ row: { roleId: "visual-critic" }, engine: "claude" }]);
  for (const change of codexOnly.changes) expect(change.config).toEqual(equivalentConfig(shipped(change.row), "codex", change.row));

  /* Antigravity only: the rule never lands a row on Gemini by itself (the operator's rule, 2026-12-09), so every row stays
     where it is, and the rows whose engine is out say what they need. */
  const agyOnly = accountsMove(roles, accounts(false, false, true));
  expect(agyOnly.count).toBe(0);
  expect(agyOnly.changes).toEqual([]);
  expect(agyOnly.to).toEqual([]);
  expect(agyOnly.waiting).toEqual([]);

  /* Nothing signed in: the shipped table, nothing moved and nothing said to wait. */
  const nothing = accountsMove(roles, accounts(false, false, false));
  expect(nothing.count).toBe(0);
  expect(nothing.waiting).toEqual([]);

  /* The first signed-in engine in the order Claude, Codex, Antigravity takes the rows: with Codex and Antigravity the Claude rows land on Codex. */
  const noClaude = accountsMove(roles, accounts(false, true, true));
  expect(noClaude.to).toEqual(["codex"]);
  expect(noClaude.count).toBe(on("claude").length - 1);
});

test("a row the install changed stays while its engine is signed in, goes back to its shipped runtime when only that engine is, and moves on from where it stands otherwise", async () => {
  const own: RoleConfig = { engine: "claude", model: "opus", effort: "medium" };
  expect((await serverPut({ overrides: { reviewer: { config: own } } })).status).toBe(200);
  const { roles } = await serverCatalog();
  const reviewer = { roleId: "reviewer" } as const;
  expect(shippedOf(roles, reviewer)!.engine).toBe("codex");

  /* Its engine is signed in: the person's change stands. */
  expect(accountsMove(roles, accounts(true, true, false)).rows.map(rowId)).not.toContain("reviewer");
  expect(accountsMove(roles, accounts(true, false, false)).rows.map(rowId)).not.toContain("reviewer");
  /* Its engine is not, and its shipped engine is: the row resets, and Undo gives the change back. */
  const back = accountsMove(roles, accounts(false, true, false));
  expect(back.changes.find((change) => rowId(change.row) === "reviewer")).toEqual({ row: reviewer, config: null });
  expect(back.undo.find((change) => rowId(change.row) === "reviewer")).toEqual({ row: reviewer, config: own });
  /* Neither is, and only Antigravity is signed in: the rule does not put the row there, so it stays. */
  expect(accountsMove(roles, accounts(false, false, true)).rows.map(rowId)).not.toContain("reviewer");

  /* A row the person confirmed onto Antigravity, with that engine signed out and the shipped one too: it moves on from
     where it stands to the Claude or Codex account that is signed in, and Undo gives the Antigravity row back. */
  const ownAgy = equivalentConfig(own, "antigravity", reviewer);
  expect((await serverPut({ overrides: { reviewer: { config: ownAgy } }, confirmAntigravity: ["reviewer"] })).status).toBe(200);
  const withAgy = (await serverCatalog()).roles;
  const onward = accountsMove(withAgy, accounts(true, false, false));
  expect(onward.changes.find((change) => rowId(change.row) === "reviewer")!.config).toEqual(equivalentConfig(ownAgy, "claude", reviewer));
  expect(onward.undo.find((change) => rowId(change.row) === "reviewer")).toEqual({ row: reviewer, config: ownAgy });
});

/* ------- the step ------- */

test("Claude only: one row per role with its three controls, the rest under More, the lead says what moved, and reading, unfolding and changing write nothing", async () => {
  const { roles } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));
  const movedIds = moved.rows.map(rowId);
  const { host, api } = await mountStep(accounts(true, false, false));
  expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-roles-layout")).toBe("table");
  expect(text(host.querySelector("[data-onboarding-roles-lead]"))).toBe(`Only Claude is signed in. ${moved.count} roles that would run on another engine start on Claude.`);
  /* The six roles a person meets first, each on one row: its name, the engine segments, the model and the effort, as the accounts fitted them. */
  expect(shownRows(host)).toEqual(MAIN);
  expect(MAIN.length + MORE.length).toBe(ALL_ROWS.length);
  expect(Array.from(host.querySelectorAll("[data-roles-head] > span")).map((cell) => cell.textContent)).toEqual(["Role", "Engine", "Model", "Effort"]);
  for (const row of Array.from(host.querySelectorAll("[data-roles-row]"))) {
    const id = row.getAttribute("data-roles-row")!;
    expect(row.querySelector("[data-roles-row-name]")?.textContent).toBeTruthy();
    expect(Array.from(row.querySelectorAll("[data-engine-segment]")).map((node) => node.getAttribute("data-engine-segment"))).toEqual(["claude", "codex", "antigravity"]);
    expect(row.querySelectorAll("select")).toHaveLength(2);
    expect(row.getAttribute("data-roles-row-engine")).toBe("claude");
    expect(text(row.querySelector("[data-roles-row-note]"))).toBe(movedIds.includes(id) ? "moved from Codex" : "");
    expect(row.querySelector("[data-roles-reset]")).toBeNull();
  }
  /* One line for the rest: how many, and how many of them the accounts moved. */
  const toggle = host.querySelector("[data-roles-more-toggle]")!;
  const movedMore = MORE.filter((id) => movedIds.includes(id)).length;
  expect(movedMore).toBeGreaterThan(0);
  expect(text(toggle.querySelector("[data-roles-more-name]"))).toBe("More");
  expect(text(toggle.querySelector("[data-roles-more-count]"))).toBe(`${MORE.length} roles · ${movedMore} moved`);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-roles-rows=more]")).toBeNull();
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe(`Continue saves ${moved.count} roles as shown. To change them later or undo this: Settings → Roles and workers.`);
  expect(api.action.current).not.toBeNull();

  /* "More" unfolds the variants and the rarely used roles under the six, with the same controls, and folds them again. */
  await openMore(host);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.getAttribute("aria-controls")).toBe(host.querySelector("[data-roles-rows=more]")!.id);
  expect(shownRows(host)).toEqual([...MAIN, ...MORE]);
  for (const id of MORE) {
    expect(rowOf(host, id).querySelectorAll("select")).toHaveLength(2);
    expect(text(rowOf(host, id).querySelector("[data-roles-row-note]"))).toBe(movedIds.includes(id) ? "moved from Codex" : "");
  }

  /* A change by hand reads "changed" with Reset, and Reset gives the row back to what the accounts gave it. */
  const effort = rowOf(host, "builder").querySelectorAll("select")[1] as HTMLSelectElement;
  await act(async () => { effort.value = "medium"; effort.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  expect(text(rowOf(host, "builder").querySelector("[data-roles-row-note]"))).toBe("changed");
  await click(host.querySelector("[data-roles-reset=builder]"));
  expect(text(rowOf(host, "builder").querySelector("[data-roles-row-note]"))).toBe("moved from Codex");
  expect((rowOf(host, "builder").querySelectorAll("select")[1] as HTMLSelectElement).value).toBe("high");

  /* A folded row that waits for an engine is counted on the More line, so it is said with the rows put away. */
  expect(toggle.querySelector("[data-roles-more-needs]")).toBeNull();
  await click(rowOf(host, "builder:docs").querySelector("[data-engine-segment=codex]"));
  await openMore(host);
  expect(shownRows(host)).toEqual(MAIN);
  expect(text(toggle.querySelector("[data-roles-more-needs=codex]"))).toBe("1 needs Codex");
  expect(text(toggle.querySelector("[data-roles-more-count]"))).toBe(`${MORE.length} roles · ${movedMore - (movedIds.includes("builder:docs") ? 1 : 0)} moved`);

  expect(puts()).toEqual([]);
  expect(await storedRows()).toEqual(Object.fromEntries(ALL_ROWS.map((row) => [rowId(row), shippedOf(roles, row)])));
});

test("Continue writes the moved rows once against the revision it read, and Undo in the table restores exactly what each row was", async () => {
  /* Two rows the install had already changed, both on Codex: one by model, one by a memory cap alone. */
  const cap = 6 * 2 ** 30;
  const custom = { reviewer: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "medium" } }, builder: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap } } };
  expect((await serverPut({ overrides: custom })).status).toBe(200);
  const before = await storedRows();
  const { roles, revision } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));

  const { host, api, press } = await mountStep(accounts(true, false, false));
  expect(puts()).toEqual([]);
  expect(await press()).toBe(true);
  expect(puts()).toHaveLength(1);
  const body = puts()[0]!.body as { expectedRevision: string; overrides: Record<string, unknown> };
  expect(body.expectedRevision).toBe(revision);
  expect(rowsOf(body)).toEqual(moved.rows.map(rowId).sort());
  expect(api.saving).toEqual([true, false]);
  /* The store holds every moved row on Claude, the cap carried along, and nothing else changed. */
  const after = await storedRows();
  for (const row of ALL_ROWS) {
    const id = rowId(row);
    if (moved.rows.some((other) => rowId(other) === id)) expect(after[id]!.engine).toBe("claude");
    else expect(after[id]).toEqual(before[id]);
  }
  expect(after.builder!.agentMemoryMaxBytes).toBe(cap);
  /* Nothing is left to write: the note stops promising a save, and a second press sends nothing. */
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe("You can change the roles later: Settings → Roles and workers.");
  expect(await press()).toBe(true);
  expect(puts()).toHaveLength(1);

  /* The table that opens later from the menu shows the receipt, and Undo writes every row back. */
  const table = await mountTable(accounts(true, false, false));
  expect(text(table.querySelector("[data-mapping-receipt]"))).toContain(`Moved ${moved.count} roles to Claude.`);
  /* Under the receipt each row it counts reads the receipt's word, the two the install had changed included; the rest keep their own state. */
  const tableRow = (id: string) => table.querySelector(`[data-mapping-row='${id}']`);
  const shown = moved.rows.map(rowId).filter((id) => tableRow(id));
  expect(shown).toEqual(expect.arrayContaining(["builder", "reviewer"]));
  for (const id of shown) {
    expect(text(tableRow(id)!.querySelector(`[data-mapping-moved='${id}']`))).toBe("moved from Codex");
    expect(tableRow(id)!.querySelector("[data-mapping-reset]")).toBeNull();
    expect(text(tableRow(id))).not.toContain("changed");
  }
  await click(table.querySelector("[data-mapping-undo]"));
  expect(puts()).toHaveLength(2);
  expect(rowsOf(puts()[1]!.body)).toEqual(moved.rows.map(rowId).sort());
  expect(await storedRows()).toEqual(before);
  expect(table.querySelector("[data-mapping-receipt]")).toBeNull();
  /* With the receipt gone, the rows the install had changed say so again, with Reset. */
  expect(table.querySelector("[data-mapping-moved]")).toBeNull();
  expect(table.querySelector("[data-mapping-reset='builder']")).not.toBeNull();
  expect(table.querySelector("[data-mapping-reset='reviewer']")).not.toBeNull();
});

test("the table's own move names its rows by the receipt's word, and a row changed after it reads changed again", async () => {
  const { roles } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));
  const table = await mountTable(accounts(true, false, false));
  await click(table.querySelector("[data-mapping-banner] [data-mapping-move]"));
  expect(text(table.querySelector("[data-mapping-receipt]"))).toContain(`Moved ${moved.count} roles to Claude.`);
  const ids = moved.rows.map(rowId).filter((id) => table.querySelector(`[data-mapping-row='${id}']`));
  expect(ids.length).toBeGreaterThan(0);
  for (const id of ids) expect(text(table.querySelector(`[data-mapping-moved='${id}']`))).toBe("moved from Codex");
  expect(table.querySelector("[data-mapping-reset]")).toBeNull();
  /* A change by hand clears the receipt: the row is the person's now, and reads changed with Reset. */
  const effort = table.querySelectorAll<HTMLSelectElement>(`[data-mapping-row='${ids[0]}'] select`)[1]!;
  const other = [...effort.options].map((option) => option.value).find((value) => value !== effort.value)!;
  await act(async () => {
    effort.value = other;
    effort.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
  });
  expect(table.querySelector("[data-mapping-receipt]")).toBeNull();
  expect(table.querySelector("[data-mapping-moved]")).toBeNull();
  expect(table.querySelector(`[data-mapping-reset='${ids[0]}']`)).not.toBeNull();
});

test("a capped row sent back to its shipped engine keeps its memory cap on Continue, and Undo restores the row exactly", async () => {
  /* The architect ships on Claude; this install put it on Codex with a memory cap. Only Claude is signed in. */
  const cap = 6 * 2 ** 30;
  const { roles: shippedRoles } = await serverCatalog();
  const shipped = shippedOf(shippedRoles, { roleId: "architect" })!;
  expect(shipped.engine).toBe("claude");
  const custom = { engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap } as const;
  expect((await serverPut({ overrides: { architect: { config: custom } } })).status).toBe(200);
  const before = await storedRows();
  const { roles } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));
  /* The rule sends the row home and writes the cap with it: a reset would drop the cap. */
  expect(moved.changes.find((change) => change.row.roleId === "architect")!.config).toEqual({ ...shipped, agentMemoryMaxBytes: cap });

  const { host, press } = await mountStep(accounts(true, false, false));
  expect(text(rowOf(host, "architect").querySelector("[data-roles-row-note]"))).toBe("moved from Codex");
  expect(await press()).toBe(true);
  expect(puts()).toHaveLength(1);
  expect((await storedRows()).architect).toEqual({ ...shipped, agentMemoryMaxBytes: cap });

  /* The menu's table offers no further move for the row, and Undo puts the Codex row back as it was. */
  const table = await mountTable(accounts(true, false, false));
  await click(table.querySelector("[data-mapping-undo]"));
  expect(puts()).toHaveLength(2);
  expect((await storedRows()).architect).toEqual(custom);
  expect(await storedRows()).toEqual(before);
});

test("a row pointed at an engine with no account says what it needs, is written as picked, and is not moved back when the step is opened again", async () => {
  const { roles } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));
  const { host, render, press, session } = await mountStep(accounts(true, false, false));
  /* Antigravity has no account: its segment stays selectable and says so by its label. */
  const agy = rowOf(host, "builder").querySelector<HTMLButtonElement>("[data-engine-segment=antigravity]")!;
  expect(agy.disabled).toBe(false);
  expect(agy.getAttribute("aria-label")).toBe("Antigravity is not connected");
  await click(agy);
  expect(rowOf(host, "builder").getAttribute("data-roles-row-engine")).toBe("antigravity");
  expect(text(rowOf(host, "builder").querySelector("[data-roles-row-note]"))).toBe("needs Antigravity");
  expect(host.querySelector("[data-roles-reset=builder]")).not.toBeNull();
  /* The row is one of the six on screen: it says so itself, and the More line counts only the rows it holds. */
  expect(host.querySelector("[data-roles-more-needs]")).toBeNull();
  expect(text(host.querySelector("[data-onboarding-roles-lead]"))).toBe(`Only Claude is signed in. ${moved.count - 1} roles that would run on another engine start on Claude. Still needs Antigravity: Builder.`);

  /* Continue asks before a row goes to Antigravity: it names the row and Gemini, and writes nothing yet. */
  expect(await press()).toBe(false);
  expect(puts()).toEqual([]);
  expect(host.querySelector("[data-mapping-agy-confirm]")!.textContent).toContain("Antigravity (Gemini)");
  expect(host.querySelector("[data-mapping-agy-rows]")!.textContent).toStartWith("Roles: ");
  await click(host.querySelector("[data-mapping-agy-yes]"));
  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toMatchObject({ confirmAntigravity: ["builder"] });
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  const picked = (await storedRows()).builder!;
  expect(picked.engine).toBe("antigravity");
  expect(picked).toEqual(equivalentConfig(shippedOf(roles, { roleId: "builder" })!, "antigravity", { roleId: "builder" }));

  /* Back to Accounts and on to Roles again: the step is mounted anew and finds the person's pick where they left it. */
  await render({ shown: false });
  await render({ shown: true });
  await openMore(host);
  expect(rowOf(host, "builder").getAttribute("data-roles-row-engine")).toBe("antigravity");
  expect(text(rowOf(host, "builder").querySelector("[data-roles-row-note]"))).toBe("needs Antigravity");
  /* The rows the accounts moved still read as moved, now that they are written. */
  expect(text(rowOf(host, "builder:apply-fixes").querySelector("[data-roles-row-note]"))).toBe("moved from Codex");
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe("You can change the roles later: Settings → Roles and workers.");
  expect(await press()).toBe(true);
  expect(puts()).toHaveLength(1);

  /* Reset gives the row to the accounts' rule, a second Continue writes that one row, and the receipt covers both writes. */
  await click(host.querySelector("[data-roles-reset=builder]"));
  expect(text(rowOf(host, "builder").querySelector("[data-roles-row-note]"))).toBe("moved from Codex");
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe("Continue saves 1 role as shown. To change it later or undo this: Settings → Roles and workers.");
  expect(await press()).toBe(true);
  expect(puts()).toHaveLength(2);
  expect(rowsOf(puts()[1]!.body)).toEqual(["builder"]);
  expect(session("before")).toEqual(moved.rows.map(rowId).sort());
  const table = await mountTable(accounts(true, false, false));
  expect(text(table.querySelector("[data-mapping-receipt]"))).toContain(`Moved ${moved.count} roles to Claude.`);
  await click(table.querySelector("[data-mapping-undo]"));
  expect(await storedRows()).toEqual(Object.fromEntries(ALL_ROWS.map((row) => [rowId(row), shippedOf(roles, row)])));
});

test("a refused write keeps the step with its reason and the store as it was, and the next press writes", async () => {
  const before = await storedRows();
  const { host, press } = await mountStep(accounts(true, false, false));
  interceptPut = () => jsonResponse({ error: "the roles file is read-only" }, 500);
  expect(await press()).toBe(false);
  expect(text(host.querySelector("[role=alert]"))).toBe("Could not save the mapping: the roles file is read-only. Nothing changed.");
  expect(await storedRows()).toEqual(before);
  /* A write that never reaches the server is said the same way. */
  interceptPut = () => { throw new Error("network down"); };
  expect(await press()).toBe(false);
  expect(text(host.querySelector("[role=alert]"))).toBe("Could not save the mapping: network down. Nothing changed.");
  expect(await press()).toBe(true);
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect((await storedRows()).builder!.engine).toBe("claude");
});

test("a mapping changed elsewhere after the step read it: the real 409 keeps the step, shows the server's rows, and the next press writes against them", async () => {
  const { roles } = await serverCatalog();
  const moved = accountsMove(roles, accounts(true, false, false));
  const { host, press } = await mountStep(accounts(true, false, false));
  /* Another window gives the deployer a Claude runtime of its own after the step has read the mapping. */
  const elsewhere: RoleConfig = { engine: "claude", model: "opus", effort: "medium" };
  expect((await serverPut({ overrides: { deployer: { config: elsewhere } } })).status).toBe(200);
  expect(await press()).toBe(false);
  expect(text(host.querySelector("[role=alert]"))).toBe("The roles were changed somewhere else in the meantime. Check them and press Continue again.");
  expect((await storedRows()).builder!.engine).toBe("codex");
  /* The step now shows the server's rows: the deployer is no longer one of the rows to move, and its change stands. */
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe(`Continue saves ${moved.count - 1} roles as shown. To change them later or undo this: Settings → Roles and workers.`);
  expect(await press()).toBe(true);
  const after = await storedRows();
  expect(after.deployer).toEqual(elsewhere);
  expect(after.builder!.engine).toBe("claude");
  expect(rowsOf(puts().at(-1)!.body)).not.toContain("deployer");
});

test("a second press while a write is out joins that write: one request", async () => {
  const { api } = await mountStep(accounts(true, false, false));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  interceptPut = async (body) => { await held; return serverPut(body); };
  let first!: Promise<boolean>, second!: Promise<boolean>;
  await act(async () => { first = api.action.current!(); second = api.action.current!(); await settle(); });
  expect(puts()).toHaveLength(1);
  expect(api.saving).toEqual([true]);
  await act(async () => { release(); await settle(); });
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(puts()).toHaveLength(1);
  expect(api.saving).toEqual([true, false]);
});

test("a row changed while a write is out keeps its change: the answer to the write does not put the older picks back", async () => {
  const { host, api, session } = await mountStep(accounts(true, false, false));
  await openMore(host);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  interceptPut = async (body) => { await held; return serverPut(body); };
  let write!: Promise<boolean>;
  await act(async () => { write = api.action.current!(); await settle(); });
  expect(puts()).toHaveLength(1);
  /* The write is out: the person points the docs builder at Codex meanwhile. */
  await click(rowOf(host, "builder:docs").querySelector("[data-engine-segment=codex]"));
  expect(rowOf(host, "builder:docs").getAttribute("data-roles-row-engine")).toBe("codex");
  await act(async () => { release(); await settle(); });
  expect(await write).toBe(true);
  /* The store holds what was sent; the later pick is still on screen and still to be saved. */
  expect((await storedRows())["builder:docs"]!.engine).toBe("claude");
  expect(rowOf(host, "builder:docs").getAttribute("data-roles-row-engine")).toBe("codex");
  expect(session("edits")).toEqual(["builder:docs"]);
  expect(text(host.querySelector("[data-onboarding-roles-note]"))).toBe("Continue saves 1 role as shown. To change it later or undo this: Settings → Roles and workers.");
  await act(async () => { expect(await api.action.current!()).toBe(true); await settle(); });
  expect((await storedRows())["builder:docs"]!.engine).toBe("codex");
});

test("until every account read has answered the step claims nothing and offers no write, even with one engine already known", async () => {
  const { host, api, render } = await mountStep(accounts(true, false, false), { settled: false });
  expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-onboarding-roles")).toBe("loading");
  expect(host.querySelector("[data-onboarding-roles-lead]")).toBeNull();
  expect(api.action.current).toBeNull();
  /* The footer's Continue is held for as long: the step has never said it is ready. */
  expect(api.ready).toEqual([false]);
  /* The late answer says Codex is signed in too: nothing moves. */
  await render({ statuses: accounts(true, true, false), settled: true });
  expect(api.ready).toEqual([false, false, true]);
  expect(text(host.querySelector("[data-onboarding-roles-lead]"))).toBe("Claude and Codex are signed in. Every role starts on its usual engine.");
  expect(api.action.current).not.toBeNull();
  expect(await act(async () => api.action.current!())).toBe(true);
  expect(puts()).toEqual([]);
});

test("nothing signed in: the shipped mapping with one sentence, no row said to move or to wait, and Continue writes nothing", async () => {
  const { roles } = await serverCatalog();
  const { host, press } = await mountStep(accounts(false, false, false));
  expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-onboarding-roles")).toBe("nothing");
  expect(text(host.querySelector("[data-onboarding-roles-lead]"))).toBe("No agent account is signed in yet. These are the usual engines; sign in to an account to start.");
  expect(host.querySelector("[data-roles-more-needs]")).toBeNull();
  expect(text(host.querySelector("[data-roles-more-count]"))).toBe(`${MORE.length} roles`);
  await openMore(host);
  expect(shownRows(host)).toEqual([...MAIN, ...MORE]);
  expect(host.querySelector("[data-roles-row-note]")).toBeNull();
  expect(rowOf(host, "architect").getAttribute("data-roles-row-engine")).toBe(shippedOf(roles, { roleId: "architect" })!.engine);
  expect(await press()).toBe(true);
  expect(puts()).toEqual([]);
});

test("Codex only and Antigravity only: the rows that cannot move say what they need, in the lead and on the row", async () => {
  const codex = await mountStep(accounts(false, true, false));
  expect(text(codex.host.querySelector("[data-onboarding-roles-lead]"))).toEndWith("start on Codex. Still needs Claude: Visual critic.");
  expect(text(rowOf(codex.host, "visual-critic").querySelector("[data-roles-row-note]"))).toBe("needs Claude");
  expect(rowOf(codex.host, "visual-critic").querySelector("[data-roles-reset]")).toBeNull();
  expect(text(rowOf(codex.host, "architect").querySelector("[data-roles-row-note]"))).toBe("moved from Claude");
  /* The critic's other segments are refused, as in the mapping's table. */
  expect(rowOf(codex.host, "visual-critic").querySelector<HTMLButtonElement>("[data-engine-segment=codex]")!.disabled).toBe(true);

  /* Antigravity alone moves nothing: no row lands on Gemini from the accounts, and every row whose engine is out says what it needs. */
  const agy = await mountStep(accounts(false, false, true));
  const lead = text(agy.host.querySelector("[data-onboarding-roles-lead]"));
  expect(lead).toStartWith("Only Antigravity is signed in.");
  expect(lead).not.toContain("start on");
  expect(text(rowOf(agy.host, "orchestrator").querySelector("[data-roles-row-note]"))).toBe("needs Claude");
  expect(text(rowOf(agy.host, "visual-critic").querySelector("[data-roles-row-note]"))).toBe("needs Claude");
  expect(text(rowOf(agy.host, "builder").querySelector("[data-roles-row-note]"))).toBe("needs Codex");
  expect(agy.host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  expect(await agy.press()).toBe(true);
  expect(puts()).toEqual([]);
  const stored = await storedRows();
  expect(ALL_ROWS.filter((row) => stored[rowId(row)]!.engine === "antigravity")).toEqual([]);
});

test("Keep as is on the step's confirmation takes back the pick for Antigravity and writes nothing", async () => {
  const { host, press, session } = await mountStep(accounts(true, true, true));
  await click(rowOf(host, "builder").querySelector("[data-engine-segment=antigravity]"));
  expect(session("edits")).toEqual(["builder"]);
  expect(await press()).toBe(false);
  expect(host.querySelector("[data-mapping-agy-confirm]")).not.toBeNull();
  await click(host.querySelector("[data-mapping-agy-no]"));
  expect(host.querySelector("[data-mapping-agy-confirm]")).toBeNull();
  expect(session("edits")).toEqual([]);
  expect(rowOf(host, "builder").getAttribute("data-roles-row-engine")).not.toBe("antigravity");
  expect(await press()).toBe(true);
  expect(puts()).toEqual([]);
  expect((await storedRows()).builder!.engine).not.toBe("antigravity");
});

test("on a phone a row is its name and runtime, one row at a time opens for its controls, and an open row's selects carry regular weight", async () => {
  const { host } = await mountStep(accounts(true, true, false), { phone: true });
  expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-roles-layout")).toBe("compact");
  /* No column heads over rows that hold no columns. */
  expect(host.querySelector("[data-roles-head]")).toBeNull();
  expect(shownRows(host)).toEqual(MAIN);
  await openMore(host);
  const rows = Array.from(host.querySelectorAll("[data-roles-row]"));
  expect(rows).toHaveLength(ALL_ROWS.length);
  for (const row of rows) {
    expect(row.querySelector("[data-roles-row-name]")?.textContent).toBeTruthy();
    expect(row.querySelectorAll("[data-roles-runtime]")).toHaveLength(1);
    expect(row.querySelector("select")).toBeNull();
  }
  expect(text(rowOf(host, "builder").querySelector("[data-roles-runtime]"))).toBe("GPT-6.1-Sol · high");
  await click(host.querySelector("[data-roles-row-toggle='builder']"));
  expect(host.querySelectorAll("[data-roles-row-fields]")).toHaveLength(1);
  expect(rowOf(host, "builder").querySelectorAll("select")).toHaveLength(2);
  for (const select of Array.from(rowOf(host, "builder").querySelectorAll("select"))) {
    expect(select.className).toContain("font-normal");
    expect(select.className).not.toContain("font-semibold");
  }
  await click(host.querySelector("[data-roles-row-toggle='builder:docs']"));
  expect(host.querySelectorAll("[data-roles-row-fields]")).toHaveLength(1);
  expect(rowOf(host, "builder").querySelector("select")).toBeNull();
  expect(host.querySelector("[data-roles-row-toggle='builder:docs']")?.getAttribute("aria-expanded")).toBe("true");
  /* A change made in the open row shows on its closed line too. */
  await click(rowOf(host, "builder:docs").querySelector("[data-engine-segment=codex]"));
  await click(host.querySelector("[data-roles-row-toggle='builder:docs']"));
  expect(host.querySelectorAll("[data-roles-row-fields]")).toHaveLength(0);
  expect(text(rowOf(host, "builder:docs"))).toContain("changed");
  expect(rowOf(host, "builder:docs").querySelector("[data-engine-mark=codex]")).not.toBeNull();
});

test("a mapping that cannot be read says so with Retry, writes nothing, and Retry reads it", async () => {
  let fail = true;
  dom.setRoute((url, init) => {
    if (!url.includes("/api/roles")) return undefined;
    if (init?.method === "PUT") return serverPut(JSON.parse(String(init.body)));
    return fail ? jsonResponse({ error: "down" }, 503) : serverGet();
  });
  const { host, api } = await mountStep(accounts(true, false, false));
  expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-onboarding-roles")).toBe("offline");
  /* Nothing to write, and nothing holds Continue: the guide stays ungated. */
  expect(api.action.current).toBeNull();
  expect(api.ready.at(-1)).toBe(true);
  fail = false;
  await click(host.querySelector("[data-onboarding-roles] button"));
  expect(shownRows(host)).toEqual(MAIN);
  expect(api.action.current).not.toBeNull();
});

test("the lead and every count read in Ukrainian with its own plural forms", async () => {
  const { roles } = await serverCatalog();
  const uk = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("uk", key, params);
  const flat = (value: string) => value.replaceAll(" ", " ");
  const moved = accountsMove(roles, accounts(true, false, false)).count;
  const form = moved % 10 === 1 && moved % 100 !== 11 ? "роль, яка працювала б на іншому рушії, запускається" : moved % 10 >= 2 && moved % 10 <= 4 && (moved % 100 < 12 || moved % 100 > 14) ? "ролі, які працювали б на іншому рушії, запускаються" : "ролей, які працювали б на іншому рушії, запускаються";
  expect(flat(rolesLead(rolesView(roles, accounts(true, false, false)), uk))).toBe(`Вхід виконано лише в Claude. ${moved} ${form} на Claude.`);
  expect(flat(rolesLead(rolesView(roles, accounts(true, true, true)), uk))).toBe("Вхід виконано в Claude, Codex і Antigravity. Кожна роль запускається на своєму звичному рушії.");
  expect(flat(rolesLead(rolesView(roles, accounts(false, true, false)), uk))).toEndWith("запускаються на Codex. Ще потрібен Claude: Критик вигляду.");
  expect(flat(rolesLead(rolesView(roles, accounts(false, false, false)), uk))).toBe("Жоден акаунт агента ще не увійшов. Нижче звичні рушії; щоб почати, увійдіть в акаунт.");
  /* English names three engines without a comma before "and". */
  expect(rolesLead(rolesView(roles, accounts(true, true, true)), t)).toBe("Claude, Codex and Antigravity are signed in. Every role starts on its usual engine.");
  /* A row the install had changed, with nothing to move: the lead does not call its engine the usual one. */
  expect((await serverPut({ overrides: { reviewer: { config: { engine: "claude", model: "opus", effort: "high" } } } })).status).toBe(200);
  const changed = (await serverCatalog()).roles;
  expect(rolesLead(rolesView(changed, accounts(true, true, false)), t)).toBe("Claude and Codex are signed in. Every role starts on the engine set for it.");
  expect(rolesView(changed, accounts(true, true, false)).rows.find((row) => row.id === "reviewer")).toMatchObject({ changed: true, movedFrom: null, needs: null });
  expect(sameRuntime(rolesView(changed, accounts(true, true, false)).rows.find((row) => row.id === "reviewer")!.config, { engine: "claude", model: "opus", effort: "high" })).toBe(true);
});

/* The step shares the table's rule: with Claude's read failed, a row that would try Claude before the signed-in
   Antigravity is not moved there, and Continue writes nothing for it. */
test("a failed read of an engine the rule would try first holds the rows it could take, and Continue writes none of them", async () => {
  const statuses: Record<RoleEngine, EngineStatus> = { claude: { connected: false, unknown: "failed", account: null }, codex: off, antigravity: on };
  const { roles } = await serverCatalog();
  const view = rolesView(roles, statuses);
  const onCodex = view.rows.filter((entry) => entry.stored.engine === "codex");
  expect(onCodex.length).toBeGreaterThan(0);
  expect(onCodex.every((entry) => sameRuntime(entry.config, entry.stored) && entry.needs === "codex")).toBe(true);
  const step = await mountStep(statuses);
  expect(await step.press()).toBe(true);
  expect(puts().flatMap((call) => rowsOf(call.body)).filter((id) => onCodex.some((entry) => entry.id === id))).toEqual([]);
});

test("a row stored in persistent mode stands at its ordinary effort, and Continue writes only what the person picks", async () => {
  const astra = { engine: "codex" as const, model: "gpt-6.3-astra", effort: "persistent" };
  const roles = (await serverCatalog()).roles.map((role) => role.id === "builder" ? { ...role, config: astra } : role);
  dom.setRoute((url, init) => !url.includes("/api/roles") ? undefined : init?.method === "PUT" ? serverPut(JSON.parse(String(init.body))) : jsonResponse({ roles }));
  for (const phone of [false, true]) {
    const { host, press } = await mountStep(accounts(true, true, false), { phone });
    if (phone) {
      expect(text(rowOf(host, "builder").querySelector("[data-roles-runtime]"))).toBe("GPT-6.3-Astra · high");
      await click(host.querySelector("[data-roles-row-toggle='builder']"));
    }
    const effort = [...rowOf(host, "builder").querySelectorAll("select")].at(-1)!;
    expect(effort.value).toBe("high");
    expect([...effort.options].map((option) => option.value)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    const sent = puts().length;
    expect(await press()).toBeTrue();
    expect(puts()).toHaveLength(sent);
    await act(async () => { effort.value = "medium"; effort.dispatchEvent(new window.Event("change", { bubbles: true })); await settle(); });
    expect(await press()).toBeTrue();
    expect(puts().slice(sent).map((call) => (call.body as { overrides: unknown }).overrides)).toEqual([{ builder: { config: { ...astra, effort: "medium" } } }]);
  }
});
