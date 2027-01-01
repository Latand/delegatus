import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import * as credentials from "@/lib/accounts/claudeCredentials";
import { NextRequest } from "next/server";

/* Everything the route touches — the binding record, the registry it reads
   carriers from — resolves inside this sandbox. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-account-binding-route-"));
const STATE = path.join(SANDBOX, "state");
const ORIGINAL_STATE = process.env.LLV_STATE_DIR;
const ORIGINAL_HOME = process.env.HOME;
fs.mkdirSync(STATE, { recursive: true });
fs.mkdirSync(path.join(SANDBOX, "home"), { recursive: true });
process.env.LLV_STATE_DIR = STATE;
process.env.HOME = path.join(SANDBOX, "home");

const { GET, POST } = await import("./route");
const { BINDINGS_SOURCE, resetAccountCollectionsForTests } = await import("@/lib/accounts/accountsStore");
const { clearAccountFixture, persistedAccountSource, seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
const { accountProjectBindings, unbindAccountFromProject } = await import("@/lib/accounts/projectBindings");

const ATLAS = "project-atlas";

/** The default legacy Claude account, the one every state directory has. */
const MAIN = "default";

beforeEach(() => {
  resetAccountCollectionsForTests();
  clearAccountFixture(BINDINGS_SOURCE);
});

afterAll(() => {
  if (ORIGINAL_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE;
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

async function readResponse(project?: string): Promise<{ status: number; payload: Record<string, unknown> }> {
  const url = project
    ? `http://127.0.0.1/api/account-project-bindings?project=${encodeURIComponent(project)}`
    : "http://127.0.0.1/api/account-project-bindings";
  const response = await GET(new NextRequest(url));
  return { status: response.status, payload: await response.json() as Record<string, unknown> };
}

async function read(project?: string): Promise<Record<string, unknown>> {
  const url = project
    ? `http://127.0.0.1/api/account-project-bindings?project=${encodeURIComponent(project)}`
    : "http://127.0.0.1/api/account-project-bindings";
  return await (await GET(new NextRequest(url))).json() as Record<string, unknown>;
}

async function mutate(body: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await POST(new NextRequest("http://127.0.0.1/api/account-project-bindings", {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1:8898" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, payload: await response.json() as Record<string, unknown> };
}

test("an unconfigured project reads as allowing every account", async () => {
  const view = await read(ATLAS) as { engines: Record<string, { restricted: boolean; allowed: { accountId: string }[] }> };
  expect(view.engines.claude?.restricted).toBe(false);
  expect(view.engines.claude?.allowed.map((account) => account.accountId)).toContain(MAIN);
  expect(view.engines.codex?.restricted).toBe(false);
});

test("binding readback discovers credentials without the lease and keeps the committed result during a racing unbind", async () => {
  const read = credentials.readClaudeCredentials;
  const held: boolean[] = [];
  let raced = false;
  const probe = spyOn(credentials, "readClaudeCredentials").mockImplementation((...args) => {
    held.push(fs.existsSync(path.join(STATE, "account-selection.lock")));
    if (!raced) { raced = true; unbindAccountFromProject("claude", MAIN, ATLAS); }
    return read(...args);
  });
  try {
    const result = await mutate({ action: "add", engine: "claude", accountId: MAIN, project: ATLAS });
    expect(result.payload).toMatchObject({ bindings: [{ accountId: MAIN }],
      project: { engines: { claude: { restricted: true, allowed: [{ accountId: MAIN }] } } } });
    expect(accountProjectBindings()).toEqual([]);
    expect(held.length).toBeGreaterThan(0);
    expect(held).not.toContain(true);
  } finally { probe.mockRestore(); }
});

test("an added binding is visible from both directions, and survives a fresh read", async () => {
  const added = await mutate({ action: "add", engine: "claude", accountId: MAIN, project: ATLAS });
  expect(added.status).toBe(200);
  expect(added.payload).toMatchObject({
    ok: true,
    changed: true,
    bindings: [{ engine: "claude", accountId: MAIN, project: ATLAS }],
    project: { engines: { claude: { restricted: true, allowed: [{ accountId: MAIN }] } } },
  });

  /* The record, not the response: an independent process-level read finds it. */
  expect(accountProjectBindings()).toMatchObject([{ engine: "claude", accountId: MAIN, project: ATLAS }]);

  const accountsSide = await read() as { accounts: Record<string, { accountId: string; projects: { project: string; displayName: string }[] }[]> };
  expect(accountsSide.accounts.claude?.find((account) => account.accountId === MAIN)?.projects)
    .toEqual([{ project: ATLAS, displayName: ATLAS }]);
});

test("the accounts side names a bound project from its remote and leaves the key in its own field", async () => {
  const { recordProjectRemote } = await import("@/lib/projects/aliases");
  const named = `repo-${"1".repeat(32)}`, nameless = `repo-${"2".repeat(32)}`;
  recordProjectRemote({ project: named, canonicalRemote: "github.com/example/lantern-shop" });
  for (const project of [named, nameless]) await mutate({ action: "add", engine: "claude", accountId: MAIN, project });
  const side = await read() as { accounts: Record<string, { accountId: string; projects: { project: string; displayName: string }[] }[]> };
  const rows = side.accounts.claude!.find((account) => account.accountId === MAIN)!.projects;
  expect(rows.sort((a, b) => a.project.localeCompare(b.project))).toEqual([
    { project: named, displayName: "lantern-shop" }, { project: nameless, displayName: "Unnamed project" },
  ]);
});

test("a removal is confirmed by the record read back, and restores the unbound answer", async () => {
  await mutate({ action: "add", engine: "claude", accountId: MAIN, project: ATLAS });
  const removed = await mutate({ action: "remove", engine: "claude", accountId: MAIN, project: ATLAS });
  expect(removed.payload).toMatchObject({ ok: true, changed: true, bindings: [] });
  const view = await read(ATLAS) as { engines: Record<string, { restricted: boolean }> };
  expect(view.engines.claude?.restricted).toBe(false);
});

test("a malformed mutation is refused and writes nothing", async () => {
  expect((await mutate({ action: "toggle", engine: "claude", accountId: MAIN, project: ATLAS })).status).toBe(400);
  expect((await mutate({ action: "add", engine: "gemini", accountId: MAIN, project: ATLAS })).status).toBe(400);
  expect((await mutate({ action: "add", engine: "claude", accountId: MAIN })).status).toBe(400);
  expect(accountProjectBindings()).toEqual([]);
});

test("a damaged record answers with the repair it needs, and never with an empty relation", async () => {
  await mutate({ action: "add", engine: "claude", accountId: MAIN, project: ATLAS });
  /* Since #1870 the record is rows, so damage is a row no reader can turn into
     a binding rather than bytes that will not parse. */
  const damaged = { schemaVersion: 1, bindings: [{ engine: "claude", accountId: MAIN }] };
  seedAccountSource(BINDINGS_SOURCE, damaged);

  /* Both reads: an empty `bindings` list with a 200 would tell the panel that
     nothing is restricted, which is the fence disappearing from the view of the
     one project that has one. */
  for (const answer of [await readResponse(), await readResponse(ATLAS)]) {
    expect(answer.status).toBe(409);
    expect(answer.payload).toMatchObject({ error: "RECORD_UNREADABLE" });
    expect(String(answer.payload.message)).toContain("account-project-bindings.json");
    expect(answer.payload.engines).toBeUndefined();
  }

  const added = await mutate({ action: "add", engine: "claude", accountId: "acct-intruder", project: ATLAS });
  expect(added.status).toBe(409);
  expect(added.payload).toMatchObject({ error: "RECORD_UNREADABLE" });
  const removed = await mutate({ action: "remove", engine: "claude", accountId: MAIN, project: ATLAS });
  expect(removed.status).toBe(409);

  /* Neither mutation wrote over the record the operator still has to repair. */
  expect(persistedAccountSource(BINDINGS_SOURCE)).toEqual(damaged);
});

test("project reads and mutation confirmations fetch only current hot carriers", async () => {
  const { Database } = await import("bun:sqlite");
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const transcript = await import("@/lib/agent/transcript");
  const scanner = await import("@/lib/scanner/describe");
  const previous = agentRegistry();
  const directory = fs.mkdtempSync(path.join(STATE, "carrier-registry-"));
  const sqliteFilename = path.join(directory, "registry.sqlite");
  let payloads = 0;
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename, onSqliteRowPayloadRead: (_collection, count) => { payloads += count; },
  });
  const peer = new Database(sqliteFilename);
  const snapshot = spyOn(registry, "readOnlySnapshot");
  const adopted = path.join(directory, "adopted.jsonl");
  const head = spyOn(transcript, "headCwd").mockImplementation(file => file === adopted ? directory : null);
  const cwd = spyOn(scanner, "projectForCwd").mockImplementation(file => file === directory ? ATLAS : null);
  try {
    setAgentRegistryForTests(registry);
    function seed(account: string | null, changes: {
      engine?: "claude" | "codex" | "copilot" | "antigravity"; project?: string | null;
      source?: string; idle?: boolean; adopted?: boolean; previousGeneration?: boolean;
    } = {}) {
      const file = changes.adopted ? adopted : path.join(directory, String(account) + ".jsonl");
      const row = registry.ensureConversation(changes.engine ?? "claude", file, account);
      const latest = row.generations[0]!;
      latest.launchProfile.project = changes.project === undefined ? ATLAS : changes.project;
      if (changes.previousGeneration) row.generations.unshift({ ...latest, accountId: "former-account" });
      row.turn.state = changes.idle ? "idle" : "busy";
      const raw = { ...row, projectOwnership: changes.source ? { project: "elsewhere", source: changes.source } : null };
      peer.query("UPDATE registry_rows SET value_json=? WHERE collection='conversations' AND row_key=?")
        .run(JSON.stringify(raw), row.id);
      return row.id;
    }
    const live = seed("a-current", { previousGeneration: true });
    seed("b-legacy", { source: "unknown-legacy-source" });
    seed("c-adopted", { project: null, adopted: true, engine: "codex" });
    seed("override", { source: "operator" });
    seed("quiet", { idle: true });
    seed("unsupported", { engine: "copilot" });
    seed("unsupported-ag", { engine: "antigravity" });
    seed(null);
    const cold = seed("archived");
    peer.query("INSERT INTO registry_archive(collection,row_key,value_json,row_order) SELECT collection,row_key,value_json,row_order FROM registry_rows WHERE collection='conversations' AND row_key=?").run(cold);
    peer.query("INSERT INTO registry_cold(collection,row_key,archive_id) VALUES ('conversations',?,last_insert_rowid())").run(cold);

    const expected = {
      claude: { carrying: [{ accountId: "a-current" }, { accountId: "b-legacy" }] },
      codex: { carrying: [{ accountId: "c-adopted" }] },
    };
    payloads = 0;
    expect(await read(ATLAS)).toMatchObject({ engines: expected });
    expect(head.mock.calls.map(call => call[0])).toEqual([adopted]);
    expect(await read("elsewhere")).toMatchObject({ engines: { claude: { carrying: [{ accountId: "override" }] } } });
    peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.turn.state','idle') WHERE collection='conversations' AND row_key=?").run(live);
    const response = await mutate({ action: "add", engine: "claude", accountId: MAIN, project: ATLAS });
    expect(response.status).toBe(200);
    expect(response.payload).toMatchObject({ project: { engines: {
      claude: { restricted: true, carrying: [{ accountId: "b-legacy" }] }, codex: expected.codex,
    } } });
    expect(snapshot).not.toHaveBeenCalled();
    expect(payloads).toBe(0);

    // A restored database can be queried before its owner installs the index.
    peer.exec("DROP INDEX IF EXISTS registry_busy_carriers");
    expect(await read(ATLAS)).toMatchObject({ engines: { codex: expected.codex } });
  } finally {
    head.mockRestore();
    cwd.mockRestore();
    snapshot.mockRestore();
    setAgentRegistryForTests(previous);
    peer.close();
    registry.close();
  }
});

test.each(["off", "sqlite"] as const)("the %s view follows routing and quota changes", async sqliteMode => {
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const codex = await import("@/lib/accounts/codex");
  const transcript = await import("@/lib/agent/transcript");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const previous = agentRegistry();
  const filename = path.join(fs.mkdtempSync(path.join(STATE, "selection-")), "registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  const peer = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  const account = codex.listCodexAccounts()[0]!;
  const catalog = spyOn(codex, "listCodexAccounts").mockReturnValue(["first", "second"]
    .map(id => ({ ...account, id, label: id, authPresent: true })));
  const head = spyOn(transcript, "headCwd");
  try {
    setAgentRegistryForTests(registry);
    registry.reconcileConversations([{
      engine: "claude", path: path.join(path.dirname(filename), "adopted.jsonl"), accountId: MAIN,
      launchProfile: emptyLaunchProfile(), turn: { state: "busy", source: "assistant", terminalAt: null },
      observedAt: new Date().toISOString(),
    }], { snapshot: false });
    peer.setEngineRouting("codex", "first");
    // A transcript lookup can take long enough for another process to reroute.
    head.mockImplementationOnce(() => { peer.setEngineRouting("codex", "second"); return null; });
    expect(await read(ATLAS)).toMatchObject({ engines: { codex: { nextChosenAccountId: "second" } } });
    expect(head).toHaveBeenCalledTimes(1);
    const now = new Date();
    peer.recordQuotaObservation({
      engine: "codex", accountId: "second", authenticated: true, observedAt: now.toISOString(),
      authCheckedAt: now.toISOString(), bootId: "fixture", provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: { usedPercent: 100, resetsAt: Math.floor(+now / 1000) + 3600 },
        weekly: null, plan: "max", capturedAt: Math.floor(+now / 1000) },
    });
    expect(await read(ATLAS)).toMatchObject({ engines: { codex: { nextChosenAccountId: "first" } } });
  } finally {
    head.mockRestore();
    catalog.mockRestore();
    setAgentRegistryForTests(previous);
    peer.close();
    registry.close();
  }
});

const choose = (accountIds: unknown, expected: unknown, over: Record<string, unknown> = {}) => mutate({
  action: "choose", engine: "claude", project: ATLAS, accountIds, expected, expectedWorkspace: null, expectedAccounts: [MAIN], ...over,
});

test("choosing accounts answers with the project's re-read view, and a list that moved answers with the current one", async () => {
  const chosen = await choose([MAIN], null);
  expect(chosen).toMatchObject({ status: 200, payload: { ok: true, changed: true, project: { engines: { claude: { restricted: true, bound: [MAIN] }, codex: { bound: null } } } } });
  const stale = await choose(null, null);
  expect(stale).toMatchObject({ status: 409, payload: { error: "CHANGED", project: { engines: { claude: { bound: [MAIN] } } } } });
  const empty = await choose([], [MAIN]);
  expect(empty).toMatchObject({ status: 400, payload: { error: "INVALID_ACCOUNT" } });
  expect(accountProjectBindings()).toMatchObject([{ accountId: MAIN, project: ATLAS }]);
  const any = await choose(null, [MAIN]);
  expect(any).toMatchObject({ status: 200, payload: { project: { engines: { claude: { restricted: false, bound: null } } } } });
});

test("an account whose sign-in lacks a token or a plan is named with its reason and is never the next launch", async () => {
  const claude = await import("@/lib/accounts/claude");
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const previous = agentRegistry();
  const registry = new AgentRegistry(path.join(fs.mkdtempSync(path.join(STATE, "unfit-")), "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const account = claude.listClaudeAccounts()[0]!;
  const catalog = spyOn(claude, "listClaudeAccounts").mockReturnValue([
    { ...account, id: "lapsed", label: "lapsed", authPresent: true, credentialGap: "no_subscription" },
    { ...account, id: "never", label: "never", authPresent: true, credentialGap: "no_subscription" },
    { ...account, id: "emptied", label: "emptied", authPresent: true, credentialGap: "signed_out" },
    { ...account, id: "ready", label: "ready", authPresent: true, credentialGap: undefined },
  ]);
  try {
    setAgentRegistryForTests(registry);
    registry.setEngineRouting("claude", "lapsed");
    const now = new Date();
    registry.recordQuotaObservation({
      engine: "claude", accountId: "lapsed", authenticated: true, observedAt: now.toISOString(), authCheckedAt: now.toISOString(), bootId: "fixture",
      provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: null, weekly: { usedPercent: 10, resetsAt: Math.floor(+now / 1000) + 3600 }, plan: "max", capturedAt: Math.floor(+now / 1000) },
    });
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: {
      nextChosenAccountId: "ready", launchable: true,
      unfit: [{ accountId: "lapsed", reason: "subscription_ended" }, { accountId: "never", reason: "no_subscription" }, { accountId: "emptied", reason: "signed_out" }],
    } } });
    catalog.mockReturnValue([{ ...account, id: "emptied", label: "emptied", authPresent: true, credentialGap: "signed_out" }]);
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: { nextChosenAccountId: null, launchable: false } } });
  } finally {
    catalog.mockRestore();
    setAgentRegistryForTests(previous);
    registry.close();
  }
});

test.each(["off", "sqlite"] as const)("the %s view calls an engine idle only while no open turn of its own is known, recorded account or not", async (sqliteMode) => {
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const previous = agentRegistry();
  const directory = fs.mkdtempSync(path.join(STATE, "idle-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode });
  const turn = (state: "busy" | "terminal", accountId: string | null) => registry.reconcileConversations([{
    engine: "claude", path: path.join(directory, "unrecorded.jsonl"), accountId,
    launchProfile: { ...emptyLaunchProfile(), project: ATLAS }, turn: { state, source: "assistant", terminalAt: null }, observedAt: new Date().toISOString(),
  }], { snapshot: false });
  try {
    setAgentRegistryForTests(registry);
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: { idle: true }, codex: { idle: true } } });
    turn("busy", null);
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: { carrying: [], idle: false }, codex: { idle: true } } });
    expect(await read("elsewhere")).toMatchObject({ engines: { claude: { idle: true } } });
    turn("terminal", null);
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: { carrying: [], idle: true } } });
  } finally {
    setAgentRegistryForTests(previous);
    registry.close();
  }
});

test("a turn somebody started on a named account outside the list says who and when; the workspace's list is told apart from the project's", async () => {
  const overrides = await import("@/lib/accounts/accountOverrides");
  const workspace = await import("@/lib/team/workspaceDefaultsRead");
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const previous = agentRegistry();
  const directory = fs.mkdtempSync(path.join(STATE, "named-"));
  const defaults = spyOn(workspace, "workspaceDefaultsForProject");
  try {
    for (const sqliteMode of ["off", "sqlite"] as const) {
      const registry = new AgentRegistry(path.join(directory, `${sqliteMode}.json`), undefined, undefined, { sqliteMode });
      try {
        setAgentRegistryForTests(registry);
        registry.reconcileConversations([{
          engine: "claude", path: path.join(directory, "named.jsonl"), accountId: "outside",
          launchProfile: { ...emptyLaunchProfile(), project: ATLAS }, turn: { state: "busy", source: "assistant", terminalAt: null }, observedAt: new Date().toISOString(),
        }], { snapshot: false });
        const conversation = registry.busyAccountCarriers()[0]!.conversationId!;
        expect(conversation).toBeTruthy();
        const journal = spyOn(overrides, "accountProjectOverrides").mockReturnValue([{
          at: "2026-12-21T13:06:00.000Z", engine: "claude", project: ATLAS, accountId: "outside", allowedAccountIds: [MAIN], reason: "outside-pool",
          actor: "operator", actorConversationId: null, conversationId: conversation, via: "launch",
        }]);
        try {
          expect(await read(ATLAS)).toMatchObject({ engines: { claude: { named: [{ accountId: "outside", at: "2026-12-21T13:06:00.000Z", actor: "operator", how: "launch" }] } } });
        } finally { journal.mockRestore(); }
      } finally {
        setAgentRegistryForTests(previous);
        registry.close();
      }
    }
    defaults.mockReturnValue({ accounts: { claude: [MAIN], codex: [] }, reportChat: null, directiveChats: [] });
    expect(await read(ATLAS)).toMatchObject({ engines: { claude: { restricted: true, bound: null, workspace: [MAIN] }, codex: { workspace: null } } });
  } finally {
    defaults.mockRestore();
    setAgentRegistryForTests(previous);
  }
});

test("the view names every account, and leaving any account over a view that misses one is refused with the current view", async () => {
  const claude = await import("@/lib/accounts/claude");
  const account = claude.listClaudeAccounts()[0]!;
  const catalog = spyOn(claude, "listClaudeAccounts").mockReturnValue([account, { ...account, id: "newer", label: "Newer" }]);
  try {
    const engines = { claude: { bound: null, accounts: [{ accountId: MAIN }, { accountId: "newer", label: "Newer" }] } };
    expect(await read(ATLAS)).toMatchObject({ engines });
    expect(await choose([MAIN], null)).toMatchObject({ status: 409, payload: { error: "CHANGED", project: { engines } } });
    expect(await choose([MAIN], null, { expectedAccounts: undefined })).toMatchObject({ status: 400, payload: { error: "INVALID_ACCOUNT" } });
    expect(accountProjectBindings()).toEqual([]);
    expect(await choose([MAIN], null, { expectedAccounts: [MAIN, "newer"] })).toMatchObject({ status: 200, payload: { project: { engines: { claude: { bound: [MAIN], accounts: [{}, {}] } } } } });
  } finally { catalog.mockRestore(); }
});

test("a workspace's list the caller did not see refuses the choice and answers with the inherited view", async () => {
  const workspaces = await import("@/lib/team/workspaceDefaultsRead");
  const inherited = spyOn(workspaces, "workspaceDefaultsForProject").mockReturnValue({ accounts: { claude: [MAIN, "other"], codex: [] }, reportChat: null, directiveChats: [] });
  try {
    expect(await choose([MAIN], null)).toMatchObject({ status: 409, payload: { error: "CHANGED", project: { engines: { claude: { bound: null, workspace: [MAIN, "other"] } } } } });
    expect(accountProjectBindings()).toEqual([]);
  } finally { inherited.mockRestore(); }
});
