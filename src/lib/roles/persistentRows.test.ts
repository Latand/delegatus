import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

/* Every interface that reads or writes a role row, and the relay target beside them,
   has to give one answer about persistent mode for the same accounts. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-persistent-rows-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });

const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { setCodexCliVersionForTest } = await import("@/lib/accounts/codexCliPersistent");
const { BINDINGS_SOURCE } = await import("@/lib/accounts/accountsStore");
const { clearAccountFixture, seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
const { closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
const { McpToolRefusal } = await import("@/lib/mcp/server");
const { newTargetSettings, readRelayStore, updateRelayStore } = await import("@/lib/externalRelay/store");
const { GET, PUT } = await import("@/app/api/roles/route");
const { PATCH } = await import("@/app/api/external-relay/relays/[id]/route");
const { runtimeForEngine, runtimeForModel } = await import("@/components/orchestrator/useMaintainerRole");
type LaunchChoice = import("@/components/orchestrator/useMaintainerRole").LaunchChoice;

const ASTRA = { engine: "codex", model: "gpt-6.3-astra", effort: "persistent" } as const;
/** `atlas` runs on the account that lists the mode, `nebula` on the one that does not. */
const SCOPES = [["atlas", true], ["nebula", false], [null, true]] as const;
const catalog = (home: string, ...efforts: string[]) => fs.writeFileSync(path.join(home, "models_cache.json"),
  JSON.stringify({ models: ["gpt-6.3-astra", "gpt-6.2-sol"].map(slug => ({ slug, supported_reasoning_levels: efforts.map(effort => ({ effort })) })) }));
let lists = { id: "", home: "" }, older = { id: "", home: "" };

beforeAll(() => {
  const account = (label: string, ...efforts: string[]) => { const made = createManagedCodexAccount(label);
    fs.writeFileSync(path.join(made.home, "auth.json"), "{}", { mode: 0o600 }); catalog(made.home, ...efforts); return made; };
  lists = account("Lists the mode", "high", "persistent");
  older = account("Older catalog", "high");
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [[lists.id, "atlas"], [older.id, "nebula"]].map(([accountId, project]) => ({ engine: "codex", accountId, project, createdAt: new Date().toISOString() })) });
  setCodexCliVersionForTest("0.180.0");
});
afterAll(() => {
  setCodexCliVersionForTest(null);
  clearAccountFixture(BINDINGS_SOURCE);
  closeAgentRegistryForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const scoped = (project: string | null) => project ? { project } : {};
const http = {
  modes: async (project: string | null) => {
    const body = await (await GET(new NextRequest(`http://127.0.0.1/api/roles${project ? `?project=${project}` : ""}`))).json() as { launchChoices: LaunchChoice[] };
    return body.launchChoices.find(choice => choice.engine === "codex")!.models;
  },
  put: async (overrides: unknown, project: string | null) => {
    const response = await PUT(new NextRequest("http://127.0.0.1/api/roles", { method: "PUT", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ overrides, ...scoped(project) }) }));
    return response.ok ? null : String(((await response.json()) as { error: string }).error);
  },
};
const tools = () => viewerMcpBindings(undefined, undefined, {
  callerAttribution: () => ({ kind: "manager", conversationId: "seat-1", role: "orchestrator" }), callerProject: () => "atlas", listPipelineRecords: () => [],
  authorizedSeats: () => [{ project: "atlas", conversationId: "seat-1" }, { project: "nebula", conversationId: "seat-2" }],
} as never);
let request = 0;
const mcp = {
  modes: async (project: string | null) => (await tools().role_presets({ clientRequestId: `read-${++request}`, detail: true, ...scoped(project) }) as unknown as { modes: Record<string, string[]> }).modes,
  put: async (overrides: unknown, project: string | null) => {
    try { await tools().role_presets({ clientRequestId: `write-${++request}`, overrides, ...scoped(project) } as never); return null; }
    catch (error) { if (error instanceof McpToolRefusal) return error.message; throw error; }
  },
};

test.each(SCOPES)("role rows and variants take persistent mode over HTTP and MCP exactly where the scope's accounts have it (%s)", async (project, offered) => {
  const models = await http.modes(project);
  expect(models.find(model => model.id === "gpt-6.3-astra")!.modes ?? []).toEqual(offered ? ["persistent"] : []);
  expect(models.find(model => model.id === "gpt-6.3-astra")!.efforts).not.toContain("persistent");
  // The older model's catalog row names the mode too; Delegatus does not offer it there.
  expect(models.find(model => model.id === "gpt-6.2-sol")!.modes).toBeUndefined();
  expect(await mcp.modes(project)).toEqual(offered ? { "gpt-6.3-astra": ["persistent"] } : {});
  for (const write of [http.put, mcp.put]) for (const overrides of [{ builder: { config: ASTRA } }, { builder: { variants: { frontend: ASTRA } } }]) {
    const refused = await write(overrides, project);
    if (offered) expect(refused).toBeNull(); else expect(refused).toContain("gpt-6.3-astra");
    const wrong = await write(JSON.parse(JSON.stringify(overrides).replaceAll("gpt-6.3-astra", "gpt-6.2-sol")), project);
    expect(wrong).toContain("gpt-6.2-sol");
  }
  expect(await http.put({ builder: { config: null, variants: { frontend: null } } }, project)).toBeNull();
});

test("an older CLI withdraws the mode from every role interface although the catalog still lists it", async () => {
  setCodexCliVersionForTest("0.176.0");
  try {
    expect(await mcp.modes("atlas")).toEqual({});
    expect(await http.put({ builder: { config: ASTRA } }, "atlas")).toContain("gpt-6.3-astra");
    expect(await mcp.put({ builder: { config: ASTRA } }, "atlas")).toContain("gpt-6.3-astra");
  } finally { setCodexCliVersionForTest("0.180.0"); }
});

test("the maintainer's picker keeps the mode where its catalog offers it and leaves it for an ordinary effort elsewhere", async () => {
  const withMode = [{ engine: "codex" as const, models: await http.modes("atlas") }], without = [{ engine: "codex" as const, models: await http.modes("nebula") }];
  expect(runtimeForEngine(withMode, ASTRA, "codex")).toEqual(ASTRA);
  expect(runtimeForModel(withMode, ASTRA, "gpt-6.2-sol")).toEqual({ engine: "codex", model: "gpt-6.2-sol", effort: "high" });
  expect(runtimeForModel(without, ASTRA, "gpt-6.3-astra")).toEqual({ ...ASTRA, effort: "high" });
});

test("a relay target takes persistent mode by the same accounts, and a cloud target never", async () => {
  const target = { ...newTargetSettings({ target_id: "target", name: "Target", answered_by: "install", fallback: "service" }) };
  const relay = { id: "mode-relay", origin: "https://relay.example", api_base: "https://relay.example/v1", name: "Relay", description: "Relay", credential: "fixture",
    owner: { namespace: "fixture", id: "owner", display_name: "Owner", handle: null }, pairedAt: "2026-11-17T00:00:00.000Z", paused: true,
    features: [], limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 }, targets: [target] };
  const origin = "http://127.0.0.1:8899";
  const patch = async (change: Record<string, unknown>) => {
    updateRelayStore(store => ({ ...store, relays: [structuredClone(relay)] }));
    const response = await PATCH(new NextRequest(`${origin}/api/external-relay/relays/${relay.id}`, { method: "PATCH",
      headers: { cookie: `llv_operator=${soloBrowserSession()}`, origin, host: "127.0.0.1:8899", "content-type": "application/json" },
      body: JSON.stringify({ target: { id: target.id, ...change } }) }), { params: Promise.resolve({ id: relay.id }) });
    return [response.status, readRelayStore().relays[0]!.targets[0]!.effort];
  };
  expect(await patch({ ...ASTRA })).toEqual([200, "persistent"]);
  expect(await patch({ ...ASTRA, project: "atlas" })).toEqual([200, "persistent"]);
  expect(await patch({ ...ASTRA, project: "nebula" })).toEqual([400, null]);
  expect(await patch({ ...ASTRA, model: "gpt-6.2-sol" })).toEqual([400, null]);
  expect(await patch({ ...ASTRA, engine: "codex-cloud" })).toEqual([400, null]);
  expect(await patch({ engine: "codex-cloud", model: "gpt-6.3-astra", effort: "high" })).toEqual([200, "high"]);

  // A configured target loses its offer: it can be switched off, edited and taken out of the mode, and not chosen again.
  const write = async (change: Record<string, unknown>) => {
    const response = await PATCH(new NextRequest(`${origin}/api/external-relay/relays/${relay.id}`, { method: "PATCH",
      headers: { cookie: `llv_operator=${soloBrowserSession()}`, origin, host: "127.0.0.1:8899", "content-type": "application/json" },
      body: JSON.stringify({ target: { id: target.id, ...change } }) }), { params: Promise.resolve({ id: relay.id }) });
    return { status: response.status, ...(await response.json() as { error?: string; reason?: string }), stored: readRelayStore().relays[0]!.targets[0]! };
  };
  updateRelayStore(store => ({ ...store, relays: [{ ...structuredClone(relay), targets: [{ ...target, ...ASTRA, enabled: true }] }] }) as never);
  setCodexCliVersionForTest("0.176.0");
  try {
    expect(await write({ enabled: false })).toMatchObject({ status: 200, stored: { enabled: false, effort: "persistent" } });
    expect(await write({ concurrency: 2 })).toMatchObject({ status: 200, stored: { concurrency: 2 } });
    for (const change of [{ enabled: true }, { effort: "persistent" }]) {
      const refused = await write(change);
      expect(refused).toMatchObject({ status: 400, error: "refused_here", stored: { enabled: false } });
      expect(refused.reason).toContain("gpt-6.3-astra");
      expect(refused.reason).toContain("0.176.0");
    }
    expect(await write({ effort: null })).toMatchObject({ status: 200, stored: { effort: null } });
    expect(await write({ enabled: true })).toMatchObject({ status: 200, stored: { enabled: true } });
  } finally { setCodexCliVersionForTest("0.180.0"); }
});
