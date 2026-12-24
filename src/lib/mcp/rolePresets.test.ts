import { hasRoleOverrides, loadRoleOverrides } from "@/lib/roles/store";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* A throwaway state directory: role-presets.json and its audit log live inside
   the sandbox, never in the operator's runtime state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-role-presets-"));
const originalStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });

afterAll(() => {
  if (originalStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { viewerMcpBindings } = await import("./bindings");
const { closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { McpToolRefusal } = await import("./server");
type Attribution = import("./bindings").CallerAttribution;
type Refusal = import("./server").McpToolRefusal;

const SEAT: Attribution = { kind: "manager", conversationId: "seat-1", role: "orchestrator" };
const GATEWAY: Attribution = { kind: "gateway", conversationId: "root-1", role: null };
const WORKER: Attribution = { kind: "agent", conversationId: "worker-1", role: "builder" };
const UNKNOWN: Attribution = { kind: "unidentified", conversationId: null, role: null };

function tools(attribution: Attribution) {
  return viewerMcpBindings(undefined, undefined, { callerAttribution: () => attribution } as never);
}

const stateFile = (name: string) => path.join(process.env.LLV_STATE_DIR!, name);
const auditLines = () => fs.existsSync(stateFile("role-presets-audit.jsonl"))
  ? fs.readFileSync(stateFile("role-presets-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  : [];

const SONNET = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
const SOL = { engine: "codex", model: "gpt-6.1-sol", effort: "high" };

type Registry = { revision: string; health: { state: string }; roles: { id: string; config: Record<string, string>; variants?: Record<string, Record<string, string>>; shipped: { config: Record<string, string> } }[]; choices: Record<string, Record<string, string[]>> };

async function read(): Promise<Registry> {
  return await tools(WORKER).role_presets({ clientRequestId: "read", detail: true }) as unknown as Registry;
}

async function refusal(call: Promise<unknown>): Promise<Refusal> {
  try {
    await call;
  } catch (error) {
    if (error instanceof McpToolRefusal) return error;
    throw error;
  }
  throw new Error("the call was not refused");
}

let stateCounter = 0;
beforeEach(() => {
  closeAgentRegistryForTests();
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${++stateCounter}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR!, { recursive: true });
});

test("the default read answers configs, variants, revision and health without the shipped detail", async () => {
  const answer = await tools(WORKER).role_presets({ clientRequestId: "plain" }) as unknown as Registry & { choices?: unknown };
  expect(answer.revision).toStartWith("roles-");
  expect(answer.health).toEqual({ state: "healthy" });
  expect(answer.roles.find((role) => role.id === "builder")!.config).toEqual(expect.objectContaining({ engine: expect.any(String) }));
  expect(Object.keys(answer.roles.find((role) => role.id === "builder")!.variants!)).toContain("frontend");
  expect(answer.roles.some((role) => "shipped" in role)).toBe(false);
  expect(answer.choices).toBeUndefined();
});

test("a read answers every role's config and variants, the revision, the health and the valid choices", async () => {
  const registry = await read();
  expect(registry.revision).toStartWith("roles-");
  expect(registry.health).toEqual({ state: "healthy" });
  expect(registry.roles.find(role => role.id === "legatus")).toMatchObject({ config: { engine: "codex", effort: "high" } });
  expect(registry.roles.map((role) => role.id)).toEqual(["orchestrator", "legatus", "reviewer", "verifier", "builder", "architect", "cleaner", "prod-auditor", "deployer", "merger", "maintainer", "curator", "issue-reporter", "visual-critic"]);
  const builder = registry.roles.find((role) => role.id === "builder")!;
  expect(builder.config).toEqual(builder.shipped.config);
  expect(Object.keys(builder.variants!)).toContain("frontend");
  expect(Object.keys(registry.roles.find((role) => role.id === "reviewer")!.variants!)).toEqual(["trivial"]);
  expect(registry.choices.claude!["claude-sonnet-5-5"]).toContain("high");
  expect(registry.choices.claude!["claude-haiku-5-5"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(registry.choices.claude!["claude-haiku-4-5"]).toContain("low");
  expect(Object.keys(registry.choices.codex!)).toContain("gpt-6.1-sol");
  expect(hasRoleOverrides()).toBe(false);
});

test("role_presets persists pinned Haiku 5.5 for trivial builder work", async () => {
  const config = { engine: "claude" as const, model: "claude-haiku-5-5", effort: "max" };
  const answer = await tools(SEAT).role_presets({
    clientRequestId: "haiku-preset",
    overrides: { builder: { variants: { trivial: config } } },
  }) as { changed: boolean };
  expect(answer.changed).toBe(true);
  expect((await read()).roles.find((role) => role.id === "builder")!.variants!.trivial).toEqual(config);
  expect(loadRoleOverrides().overrides.builder?.variants?.trivial).toEqual(config);
});

test("role_presets persists reviewed Terra efforts alongside historical saved model ids", async () => {
  const before = await read();
  const terra = { engine: "codex" as const, model: "gpt-6.1-terra", effort: "ultra" };
  const historical = { engine: "codex" as const, model: "gpt-5.6-sol", effort: "high" };
  const answer = await tools(SEAT).role_presets({
    clientRequestId: "terra-preset",
    expectedRevision: before.revision,
    overrides: { builder: { config: terra }, reviewer: { config: historical } },
  }) as { changed: boolean };
  expect(answer.changed).toBe(true);
  const after = await read();
  expect(after.roles.find(role => role.id === "builder")!.config).toEqual(terra);
  expect(after.roles.find(role => role.id === "reviewer")!.config).toEqual(historical);
  expect(after.choices.codex![terra.model]).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  expect(loadRoleOverrides().overrides.builder?.config).toEqual(terra);
  expect(loadRoleOverrides().overrides.reviewer?.config).toEqual(historical);
});

test("the seat writes a full config, and the row, the revision and an independent read agree", async () => {
  const before = await read();
  const answer = await tools(SEAT).role_presets({
    clientRequestId: "write-1",
    overrides: { builder: { config: SONNET }, reviewer: { config: SOL } },
    expectedRevision: before.revision,
  }) as { changed: boolean; revision: string; previousRevision: string; rows: { row: string; before: unknown; after: unknown }[]};
  expect(answer).toMatchObject({ changed: true, previousRevision: before.revision });
  expect(answer.revision).not.toBe(before.revision);
  expect(answer.rows.map((row) => row.row)).toEqual(expect.arrayContaining(["builder", "reviewer"]));
  expect(loadRoleOverrides().overrides).toMatchObject({ reviewer: { config: SOL } });
  const after = await read();
  expect(after.revision).toBe(answer.revision);
  expect(after.roles.find((role) => role.id === "reviewer")!.config).toEqual(SOL);
  expect(after.roles.find((role) => role.id === "builder")!.config).toEqual(SONNET);
});

test("the operator's own session may write a variant row", async () => {
  const answer = await tools(GATEWAY).role_presets({
    clientRequestId: "write-gateway",
    overrides: { builder: { variants: { frontend: { engine: "claude", model: "opus", effort: "high" } } } },
  }) as { changed: boolean };
  expect(answer.changed).toBe(true);
  expect((await read()).roles.find((role) => role.id === "builder")!.variants!.frontend).toEqual({ engine: "claude", model: "opus", effort: "high" });
});

test("null resets a row to the shipped default and the file drops it", async () => {
  const shipped = (await read()).roles.find((role) => role.id === "reviewer")!.shipped.config;
  await tools(SEAT).role_presets({ clientRequestId: "set", overrides: { reviewer: { config: SOL } } });
  const reset = await tools(SEAT).role_presets({ clientRequestId: "reset", overrides: { reviewer: { config: null } } }) as { changed: boolean; rows: { row: string; before: unknown; after: unknown }[] };
  expect(reset.changed).toBe(true);
  expect(reset.rows).toEqual([{ row: "reviewer", before: SOL, after: shipped }]);
  expect((await read()).roles.find((role) => role.id === "reviewer")!.config).toEqual(shipped);
  expect(loadRoleOverrides().overrides.reviewer).toBeUndefined();
});

test("a stale revision is refused with the current registry and writes nothing", async () => {
  const before = await read();
  await tools(SEAT).role_presets({ clientRequestId: "move", overrides: { builder: { config: SONNET } } });
  const file = JSON.stringify(loadRoleOverrides());
  const refused = await refusal(tools(SEAT).role_presets({
    clientRequestId: "stale",
    overrides: { reviewer: { config: SOL } },
    expectedRevision: before.revision,
  }));
  expect(refused.details.code).toBe("role_presets_stale_revision");
  expect((refused.details as unknown as Registry).revision).not.toBe(before.revision);
  expect((refused.details as unknown as Registry).roles.find((role) => role.id === "builder")!.config).toEqual(SONNET);
  expect(JSON.stringify(loadRoleOverrides())).toBe(file);
  expect(auditLines()).toHaveLength(1);
});

test("an unknown model is refused with the valid choices and nothing is written, not even the valid rows", async () => {
  const refused = await refusal(tools(SEAT).role_presets({
    clientRequestId: "bad-model",
    overrides: { builder: { config: SONNET }, reviewer: { config: { engine: "codex", model: "gpt-9-imaginary", effort: "high" } } },
  }));
  expect(refused.details.code).toBe("role_presets_invalid");
  expect(refused.message).toContain("gpt-9-imaginary");
  expect(refused.message).toContain("gpt-6.1-sol");
  expect(refused.details.violations).toEqual([expect.objectContaining({ field: "overrides.reviewer.config.model", expected: expect.stringContaining("gpt-6-astra") })]);
  expect(hasRoleOverrides()).toBe(false);
  expect(auditLines()).toEqual([]);
});

test("a model of the other engine, and a family the store would accept but the catalogue lacks, are refused", async () => {
  for (const config of [
    { engine: "claude", model: "gpt-6.1-sol", effort: "high" },
    { engine: "claude", model: "claude-opus-5-7", effort: "high" },
  ]) {
    const refused = await refusal(tools(SEAT).role_presets({ clientRequestId: `bad-${config.model}`, overrides: { builder: { config } } }));
    expect(refused.details.code).toBe("role_presets_invalid");
    expect(refused.message).toContain("claude-sonnet-5-6");
  }
});

test("an effort the model does not offer is refused with the valid efforts, including in a variant", async () => {
  const refused = await refusal(tools(SEAT).role_presets({
    clientRequestId: "bad-effort",
    overrides: {
      builder: { config: { engine: "claude", model: "claude-sonnet-5-5", effort: "ultra" } },
      reviewer: { variants: { trivial: { engine: "codex", model: "gpt-6.1-sol", effort: "turbo" } } },
    },
  }));
  expect(refused.details.violations).toEqual([
    expect.objectContaining({ field: "overrides.builder.config.effort", expected: "one of: low, medium, high, xhigh, max" }),
    expect.objectContaining({ field: "overrides.reviewer.variants.trivial.effort", expected: expect.stringContaining("ultra") }),
  ]);
  expect(hasRoleOverrides()).toBe(false);
});

test("a malformed patch is refused with the store's own words and the choices", async () => {
  const refused = await refusal(tools(SEAT).role_presets({ clientRequestId: "bad-role", overrides: { janitor: { config: SONNET } } }));
  expect(refused.details.code).toBe("role_presets_invalid");
  expect(refused.message).toContain("unknown role: janitor");
  expect(hasRoleOverrides()).toBe(false);
});

test("a spawned worker and an unidentified caller read but their writes are refused with a clear code", async () => {
  for (const caller of [WORKER, UNKNOWN]) {
    const refused = await refusal(tools(caller).role_presets({ clientRequestId: `worker-${caller.kind}`, overrides: { builder: { config: SONNET } } }));
    expect(refused.details.code).toBe("role_presets_write_refused");
    expect(hasRoleOverrides()).toBe(false);
    expect(auditLines()).toEqual([]);
    expect(await tools(caller).role_presets({ clientRequestId: `read-${caller.kind}` })).toHaveProperty("roles");
  }
});

test("every write appends who wrote it and each row's before and after", async () => {
  const before = await read();
  const first = await tools(SEAT).role_presets({ clientRequestId: "audit-1", overrides: { builder: { config: SONNET } } }) as { revision: string };
  const second = await tools({ ...SEAT, via: { deputy: "ghost-1" } }).role_presets({ clientRequestId: "audit-2", overrides: { builder: { config: null } } }) as { revision: string };
  const third = await tools(GATEWAY).role_presets({ clientRequestId: "audit-3", overrides: { reviewer: { config: SOL } } }) as { revision: string };
  const shipped = before.roles.find((role) => role.id === "builder")!.shipped.config;
  expect(auditLines()).toEqual([
    {
      at: expect.any(String),
      actor: { kind: "manager", conversationId: "seat-1", role: "orchestrator" },
      clientRequestId: "audit-1",
      revisionBefore: before.revision,
      revisionAfter: first.revision,
      rows: [{ row: "builder", before: shipped, after: SONNET }],
    },
    {
      at: expect.any(String),
      actor: { kind: "manager", conversationId: "seat-1", role: "orchestrator", via: { deputy: "ghost-1" } },
      clientRequestId: "audit-2",
      revisionBefore: first.revision,
      revisionAfter: second.revision,
      rows: [{ row: "builder", before: SONNET, after: shipped }],
    },
    {
      at: expect.any(String),
      actor: { kind: "gateway", conversationId: "root-1", role: null },
      clientRequestId: "audit-3",
      revisionBefore: second.revision,
      revisionAfter: third.revision,
      rows: [{ row: "reviewer", before: before.roles.find((role) => role.id === "reviewer")!.shipped.config, after: SOL }],
    },
  ]);
});

test("restoring a shipped prompt is recorded without the prompt text", async () => {
  fs.writeFileSync(stateFile("role-presets.json"), JSON.stringify({ schemaVersion: 1, overrides: { builder: { promptScaffold: "Hand-edited scaffold" } } }));
  const answer = await tools(SEAT).role_presets({ clientRequestId: "prompt", overrides: { builder: { promptScaffold: null } } }) as { rows: unknown[] };
  expect(answer.rows).toEqual([{ row: "builder:promptScaffold", before: "override", after: "shipped" }]);
  expect(JSON.stringify(auditLines())).not.toContain("Hand-edited");
});

test("expectedRevision without overrides is refused as a misuse, not silently read", async () => {
  await expect(tools(SEAT).role_presets({ clientRequestId: "misuse", expectedRevision: "roles-1-x" })).rejects.toThrow("expectedRevision applies to a write");
});

const AGY = { engine: "antigravity", model: "gemini-4-neon", effort: "high" };

test("no write moves a row onto Antigravity unless the operator's confirmation names that row, and the refusal says which rows", async () => {
  const before = await read();
  const overrides = { builder: { config: AGY, variants: { frontend: AGY } } };
  const refused = await refusal(tools(SEAT).role_presets({ clientRequestId: "agy-1", overrides }));
  expect(refused.details.code).toBe("role_presets_antigravity_unconfirmed");
  expect(refused.message).toContain("builder, builder:frontend");
  expect(refused.message).toContain("Antigravity (Gemini)");
  expect(refused.details.rows).toEqual([expect.objectContaining({ row: "builder" }), expect.objectContaining({ row: "builder:frontend" })]);
  /* A gateway (the operator's own session) is held to the same rule, and one row named is not both. */
  await refusal(tools(GATEWAY).role_presets({ clientRequestId: "agy-2", overrides }));
  await refusal(tools(SEAT).role_presets({ clientRequestId: "agy-3", overrides, confirmAntigravity: ["builder"] }));
  await expect(tools(SEAT).role_presets({ clientRequestId: "agy-4", overrides, confirmAntigravity: "builder" })).rejects.toThrow("confirmAntigravity must be a list");
  expect(hasRoleOverrides()).toBe(false);
  expect((await read()).revision).toBe(before.revision);
  expect(auditLines()).toEqual([]);

  const written = await tools(SEAT).role_presets({ clientRequestId: "agy-5", overrides, confirmAntigravity: ["builder", "builder:frontend"] }) as { changed: boolean; rows: { row: string }[] };
  expect(written.changed).toBe(true);
  expect(written.rows.map((row) => row.row)).toEqual(["builder", "builder:frontend"]);
  expect(auditLines()).toMatchObject([{ clientRequestId: "agy-5", antigravityMoves: ["builder", "builder:frontend"] }]);
});

test("moves between Claude and Codex are written without a confirmation", async () => {
  await tools(SEAT).role_presets({ clientRequestId: "plain-1", overrides: { builder: { config: SONNET }, reviewer: { config: SOL } } });
  /* Audit rows follow the registry's role order, whatever order the request named them in. */
  expect(auditLines()).toMatchObject([{ clientRequestId: "plain-1", rows: [{ row: "reviewer" }, { row: "builder" }] }]);
  expect(auditLines()[0].antigravityMoves).toBeUndefined();
});

test("a write whose audit record cannot be stored is refused and leaves the registry as it was", async () => {
  const before = await read();
  fs.mkdirSync(stateFile("role-presets-audit.jsonl"));
  const refused = await refusal(tools(SEAT).role_presets({ clientRequestId: "no-audit", overrides: { reviewer: { config: SOL } } }));
  expect(refused.details.code).toBe("role_presets_audit_unavailable");
  expect(hasRoleOverrides()).toBe(false);
  expect((await read()).revision).toBe(before.revision);

  fs.rmSync(stateFile("role-presets-audit.jsonl"), { recursive: true });
  await tools(SEAT).role_presets({ clientRequestId: "ok", overrides: { builder: { config: SONNET } } });
  const file = JSON.stringify(loadRoleOverrides());
  fs.rmSync(stateFile("role-presets-audit.jsonl"));
  fs.mkdirSync(stateFile("role-presets-audit.jsonl"));
  await refusal(tools(SEAT).role_presets({ clientRequestId: "no-audit-2", overrides: { reviewer: { config: SOL } } }));
  expect(JSON.stringify(loadRoleOverrides())).toBe(file);
});

test("a second process that writes between the read and the write makes the stale write refuse and leaves its row and only its own audit entry", async () => {
  const before = await read();
  const child = Bun.spawn(["bun", path.join(import.meta.dir, "../roles/registryLock.fixture.ts")], { stdout: "pipe", stderr: "inherit", env: { ...process.env } });
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  expect(new TextDecoder().decode(chunk.value)).toContain("locked");
  /* This call waits on the registry lock the child holds, then reads the
     registry the child wrote. */
  const refused = await refusal(tools(SEAT).role_presets({
    clientRequestId: "interleaved",
    overrides: { builder: { config: SONNET } },
    expectedRevision: before.revision,
  }));
  await child.exited;
  expect(refused.details.code).toBe("role_presets_stale_revision");
  expect((await read()).roles.find((role) => role.id === "builder")!.config).toEqual({ engine: "claude", model: "opus", effort: "high" });
  /* The other process's write is recorded by that process; the refused write adds nothing. */
  expect(auditLines()).toMatchObject([{ actor: { kind: "lock-fixture" }, rows: [{ row: "builder" }] }]);
});

test("role_presets validates catalog-backed Codex tiers and persists a reviewer default", async () => {
  const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
  const account = createManagedCodexAccount("account C");
  fs.writeFileSync(path.join(account.home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-astra", service_tiers: [{ id: "priority" }, { id: "ultrafast" }] }] }));
  const config = { engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast" };
  await tools(SEAT).role_presets({ clientRequestId: "tier-role-default", overrides: { reviewer: { config } } });
  expect((await read()).roles.find(role => role.id === "reviewer")?.config).toEqual(config);
  expect(loadRoleOverrides().schemaVersion).toBe(5);
  const refused = await refusal(tools(SEAT).role_presets({ clientRequestId: "tier-role-unoffered", overrides: { reviewer: { config: { ...config, serviceTier: "unoffered" } } } }));
  expect(refused.message).toContain(`account "account C" (${account.id}): gpt-6-astra offered: priority, ultrafast`);
  expect((await read()).roles.find(role => role.id === "reviewer")?.config).toEqual(config);
  const cleared = { engine: "codex", model: "gpt-6-astra", effort: "high" };
  await tools(SEAT).role_presets({ clientRequestId: "tier-role-clear", overrides: { reviewer: { config: cleared } } });
  expect((await read()).roles.find(role => role.id === "reviewer")?.config).toEqual(cleared);
  const saved = loadRoleOverrides();
  expect(saved.schemaVersion).toBeLessThan(5);
  expect(JSON.stringify(saved)).not.toContain("serviceTier");
});

/* One project's rows: the operator's order for one project, with the planned stages it does not reach. */
const planned = (id: string, project: string, config: Record<string, string>, over: Record<string, unknown> = {}) => ({
  id, project, state: "running", runs: [], stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Do it", next: null, ...config,
    effectiveRole: { roleId: "builder", ...config, access: "read-write", promptScaffold: "" } }], ...over,
});
function projectTools(attribution: Attribution = SEAT, pipelines: unknown[] = []) {
  return viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => attribution, callerProject: () => "one", listPipelineRecords: () => pipelines,
    authorizedSeats: () => [{ project: "one", conversationId: "seat-1" }, { project: "two", conversationId: "seat-2" }],
  } as never);
}
type ProjectRows = Record<string, { until: string | null } & Record<string, unknown>>;
const builderOf = (answer: unknown) => (answer as Registry).roles.find((role) => role.id === "builder")!.config;

test("a project write holds for that project, ends when asked, and clears back to the machine's row", async () => {
  const machine = builderOf(await read());
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const written = await projectTools().role_presets({ clientRequestId: "order", project: "one", until, overrides: { builder: { config: SOL } } });
  expect(written).toMatchObject({ changed: true, project: "one", projectRows: { builder: { until } }, rows: [{ row: "builder", before: machine, after: SOL }], plannedStages: [], plannedStagesTotal: 0 });
  expect(hasRoleOverrides()).toBe(false);
  const own = await projectTools(WORKER).role_presets({ clientRequestId: "own", project: "one" });
  expect(builderOf(own)).toEqual(SOL);
  expect((own as { projectRows: ProjectRows }).projectRows.builder!.until).toBe(until);
  expect(builderOf(await projectTools(WORKER).role_presets({ clientRequestId: "other", project: "two" }))).toEqual(machine);
  /* A read that names no project answers the machine's roles and says which rows the caller's project holds itself. */
  const plain = await projectTools(WORKER).role_presets({ clientRequestId: "plain" });
  expect(builderOf(plain)).toEqual(machine);
  expect((plain as unknown as { projectRows: { project: string; rows: ProjectRows } }).projectRows).toMatchObject({ project: "one", rows: { builder: { ...SOL, until } } });
  expect(auditLines()).toMatchObject([{ project: "one", clientRequestId: "order", actor: { kind: "manager", conversationId: "seat-1" } }]);

  expect(await projectTools().role_presets({ clientRequestId: "clear", project: "one", overrides: { builder: { config: null } } })).toMatchObject({ changed: true, projectRows: {} });
  expect(builderOf(await projectTools().role_presets({ clientRequestId: "after", project: "one" }))).toEqual(machine);
});

test("a write answers the planned stages whose creator named another runtime, in the projects it reaches", async () => {
  const pipelines = [planned("p-one", "one", SONNET), planned("p-two", "two", SONNET), planned("p-same", "one", SOL), planned("p-closed", "one", SONNET, { state: "closed" })];
  const stages = async (args: Record<string, unknown>) => ((await projectTools(SEAT, pipelines).role_presets(args as never)) as unknown as { plannedStages: { pipelineId: string; named: string[] }[] }).plannedStages;
  expect(await stages({ clientRequestId: "one", project: "one", overrides: { builder: { config: SOL } } })).toMatchObject([{ pipelineId: "p-one", stageId: "build", row: "builder", ...SONNET, named: ["engine", "model"] }]);
  /* A repeat of the order still answers what is left to change. */
  expect((await stages({ clientRequestId: "again", project: "one", overrides: { builder: { config: SOL } } })).map((stage) => stage.pipelineId)).toEqual(["p-one"]);
  /* The machine's row does not reach a project that holds its own. */
  expect((await stages({ clientRequestId: "machine", overrides: { builder: { config: SOL } } })).map((stage) => stage.pipelineId)).toEqual(["p-two"]);
});

test("a project write needs the same authority, a known project and an end in the future", async () => {
  const order = { overrides: { builder: { config: SOL } } };
  expect((await refusal(projectTools(WORKER).role_presets({ clientRequestId: "worker", project: "one", ...order }))).details.code).toBe("role_presets_write_refused");
  await refusal(projectTools().role_presets({ clientRequestId: "unknown", project: "no-such-project", ...order }));
  expect((await refusal(projectTools().role_presets({ clientRequestId: "past", project: "one", until: "2020-01-01T00:00:00.000Z", ...order }))).details.code).toBe("role_presets_invalid");
  await expect(projectTools().role_presets({ clientRequestId: "loose", until: "2099-01-01T00:00:00.000Z", ...order })).rejects.toThrow();
  await expect(projectTools().role_presets({ clientRequestId: "read-until", project: "one", until: "2099-01-01T00:00:00.000Z" })).rejects.toThrow();
  expect(fs.existsSync(stateFile("role-project-rows.json"))).toBe(false);
  expect(auditLines()).toEqual([]);
});
