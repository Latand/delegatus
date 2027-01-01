import { hasRoleOverrides, loadRoleOverrides, loadRoleRegistrySnapshot } from "@/lib/roles/store";
import type { RoleMappingAuditEntry } from "@/lib/roles/audit";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-roles-route-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { GET, PUT } = await import("./route");

type Catalog = { schemaVersion: number; roles: { id: string; promptScaffold: string; promptPreview: string; config: { engine: string; model: string; effort: string }; variants?: Record<string, { engine: string; model: string; effort: string }>; shipped: { config: unknown; promptScaffold?: string; variants?: unknown } }[] };
const file = path.join(sandbox, "role-presets.json");
const getRoles = () => GET(new NextRequest("http://127.0.0.1/api/roles"));
const put = (body: unknown) => PUT(new NextRequest("http://127.0.0.1/api/roles", {
  method: "PUT",
  headers: { host: "127.0.0.1", "content-type": "application/json" },
  body: JSON.stringify(body),
}));

beforeEach(() => { fs.rmSync(sandbox, { recursive: true, force: true }); fs.mkdirSync(sandbox, { recursive: true }); });

test("maintainer picker catalogue choices write the shared row and resolve for launches", async () => {
  const { ENGINE_MODELS } = await import("@/lib/agent/models");
  const { effortScale } = await import("@/lib/agent/efforts");
  const { resolveSpawnRole } = await import("@/lib/roles/registry");
  const catalog = await (await getRoles()).json() as Catalog & { launchChoices: { engine: "claude" | "codex" | "antigravity"; models: { id: string; efforts: string[] }[] }[] };
  expect(catalog.launchChoices.map(c => c.engine)).toEqual(["claude", "codex", "antigravity"]);
  for (const choice of catalog.launchChoices) {
    expect(choice.models.map(m => m.id)).toEqual(ENGINE_MODELS[choice.engine].map(m => m.id));
    for (const model of choice.models) {
      expect(model.efforts).toEqual([...effortScale(choice.engine, model.id)!]);
      for (const effort of model.efforts) {
        const config = { engine: choice.engine, model: model.id, effort };
        /* A move onto Antigravity needs the row named; the other engines need nothing. */
        const response = await put({ overrides: { maintainer: { config } }, ...(choice.engine === "antigravity" ? { confirmAntigravity: ["maintainer"] } : {}) });
        expect(response.status).toBe(200);
        expect((await response.json() as Catalog).roles.find(r => r.id === "maintainer")?.config).toEqual(config);
        expect(resolveSpawnRole({ role: "maintainer" })).toMatchObject({ ok: true, value: { config } });
      }
    }
  }
  const before = JSON.stringify(loadRoleOverrides());
  for (const config of [
    { engine: "codex", model: "gpt-unknown", effort: "high" },
    { engine: "claude", model: "claude-unlisted", effort: "high" },
    { engine: "claude", model: "opus", effort: "ultra" },
    { engine: "copilot", model: "auto", effort: "high" },
    { engine: "unknown", model: "auto", effort: "high" },
  ]) {
    expect((await put({ overrides: { maintainer: { config } } })).status).toBe(400);
    expect(JSON.stringify(loadRoleOverrides())).toBe(before);
  }
});

test("roles route returns all merged role definitions with scaffold previews and shipped runtimes", async () => {
  const body = await (await getRoles()).json() as Catalog;
  expect(body.schemaVersion).toBe(7);
  expect(body.roles.map((role) => role.id)).toEqual([
    "orchestrator", "legatus", "reviewer", "verifier", "builder", "architect",
    "cleaner", "prod-auditor", "deployer", "merger", "maintainer", "curator", "issue-reporter", "visual-critic",
  ]);
  expect(body.roles.find((role) => role.id === "maintainer")?.config).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" });
  expect(body.roles[0]).toMatchObject({ id: "orchestrator" });
  expect(body.roles.find((role) => role.id === "deployer")?.shipped.promptScaffold).toBe(body.roles.find((role) => role.id === "deployer")?.promptScaffold);
  const builder = body.roles.find((role) => role.id === "builder")!;
  expect(builder.variants).toEqual({
    trivial: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" },
    frontend: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" },
    docs: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" },
    "apply-fixes": { engine: "codex", model: "gpt-6-luna", effort: "high" },
    "frontend-fixes": { engine: "claude", model: "claude-sonnet-5-5", effort: "high" },
    "docs-fixes": { engine: "claude", model: "claude-sonnet-5-5", effort: "high" },
  });
  expect(builder.shipped.variants).toEqual(builder.variants);
  const reviewer = body.roles.find((role) => role.id === "reviewer")!;
  expect(reviewer.variants).toEqual({ trivial: { engine: "codex", model: "gpt-6-luna", effort: "high" } });
  expect(reviewer.shipped.variants).toEqual(reviewer.variants);
  expect((body as Catalog & { resets: unknown[] }).resets).toEqual([]);
});

/* docs/design/model-sizing-tiers.md §5: a reset row is answered until the
   operator writes that row, and §2 R1 is the mapping writer's refusal. */
test("GET answers the rows a retirement reset, and a write to the row clears it", async () => {
  const from = { engine: "claude" as const, model: "opus", effort: "xhigh" };
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, overrides: {}, retirements: { "2026-09-builder-frontend-opus-xhigh": { at: "2026-09-27T08:00:00.000Z", reset: { row: "builder:frontend", from } } } }));
  const before = await (await getRoles()).json() as { resets: unknown[] };
  expect(before.resets).toEqual([{ id: "2026-09-builder-frontend-opus-xhigh", row: "builder:frontend", from, at: "2026-09-27T08:00:00.000Z" }]);
  const restored = await put({ overrides: { builder: { variants: { frontend: from } } } });
  expect(restored.status).toBe(200);
  expect((await restored.json() as { resets: unknown[] }).resets).toEqual([]);
  expect(loadRoleOverrides()).toEqual({
    schemaVersion: 2,
    overrides: { builder: { variants: { frontend: from } } },
    retirements: { "2026-09-builder-frontend-opus-xhigh": { at: "2026-09-27T08:00:00.000Z" } },
  });
});

test("PUT refuses Sonnet on the reviewer, the architect and the orchestrator, and Haiku on those and the verifier, in words", async () => {
  const refused = await put({ overrides: { reviewer: { config: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" } } } });
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: string }).error).toBe("reviewer: Sonnet does not run orchestrator, architect or a reviewer above size=trivial, and Haiku runs none of orchestrator, architect, reviewer or verifier; name a large model (Claude Opus or Fable, or a large Codex model) or use the role's row.");
  expect((await put({ overrides: { architect: { config: { engine: "claude", model: "haiku", effort: "high" } } } })).status).toBe(400);
  expect((await put({ overrides: { verifier: { config: { engine: "claude", model: "haiku", effort: "high" } } } })).status).toBe(400);
  expect(hasRoleOverrides()).toBe(false);
});

test("a machine lock survives reads, guards launches and resets, and can be removed", async () => {
  const { resolveSpawnRole } = await import("@/lib/roles/registry");
  const { pipelineRoleLookup, resolvePipelineRole } = await import("@/lib/pipelines/roles");
  const role = "visual-critic";
  const write = (change: unknown) => put({ overrides: { [role]: change } });
  const stage = () => resolvePipelineRole({ role: { roleId: role }, engine: "claude" }, "run", pipelineRoleLookup);
  const config = { engine: "codex", model: "gpt-6.1-sol", effort: "high" } as const;
  expect((await write({ engineLock: "other" })).status).toBe(400);
  expect((await write({ engineLock: "codex" })).status).toBe(400);
  expect((await write({ config, engineLock: "codex" })).status).toBe(200);
  expect(loadRoleOverrides()).toMatchObject({ schemaVersion: 7, overrides: { [role]: { engineLock: "codex", config } } });
  const catalog = await (await getRoles()).json() as Catalog;
  expect(catalog.roles.find(row => row.id === role)).toMatchObject({ engineLock: "codex", config });
  const { roleRegistryAnswer } = await import("@/lib/roles/mcpMapping");
  expect(roleRegistryAnswer(loadRoleRegistrySnapshot()).roles).toContainEqual(expect.objectContaining({ id: role, engineLock: "codex" }));
  expect(resolveSpawnRole({ role })).toMatchObject({ ok: true, value: { config } });
  const error = "visual-critic runs on codex only";
  expect(resolveSpawnRole({ role, engine: "claude", model: "opus" })).toEqual({ ok: false, error });
  expect(stage()).toEqual({ error });
  const refused = await write({ config: null });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error });
  expect((await write({ engineLock: null })).status).toBe(200);
  expect(loadRoleOverrides().overrides[role]).toEqual({ config });
  expect(auditLines().at(-1)?.rows).toEqual([{ row: "visual-critic:engineLock", before: "codex", after: null }]);
  expect(stage().role?.engine).toBe("claude");
  expect(resolveSpawnRole({ role, engine: "claude" }).ok).toBe(true);
});

test("a lock covers every variant, including omitted rows", async () => {
  expect((await put({ overrides: { builder: { engineLock: "codex" } } })).status).toBe(400);
  expect(hasRoleOverrides()).toBe(false);
});

test("PUT admits Sonnet 5.5 on the verifier and the size=trivial reviewer", async () => {
  const sonnet = { engine: "claude", model: "claude-sonnet-5-5", effort: "medium" };
  expect((await put({ overrides: { verifier: { config: sonnet } } })).status).toBe(200);
  expect((await put({ overrides: { reviewer: { variants: { trivial: sonnet } } } })).status).toBe(200);
});

test("GET marks a malformed registry degraded while showing the shipped catalog", async () => {
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 99 }));
  const body = await (await getRoles()).json() as Catalog & { revision: string; health: { state: string; reason?: string } };
  expect(body.health).toEqual({ state: "degraded", reason: "preset unavailable" });
  expect(body.revision).toMatch(/^roles-1-/);
  expect(body.roles.find((role) => role.id === "builder")?.variants?.frontend).toEqual({ engine: "claude", model: "claude-sonnet-5-5", effort: "high" });
});

test("PUT maps a role and a builder variant, keeps a scaffold override, and answers the merged catalog", async () => {
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, overrides: { reviewer: { promptScaffold: "Custom reviewer scaffold" } } }));
  const response = await put({ overrides: {
    reviewer: { config: { engine: "claude", model: "opus", effort: "xhigh" } },
    builder: { variants: { "apply-fixes": { engine: "claude", model: "sonnet", effort: "low" } } },
  } });
  expect(response.status).toBe(200);
  const body = await response.json() as Catalog;
  expect(body.roles.find((role) => role.id === "reviewer")?.config).toEqual({ engine: "claude", model: "opus", effort: "xhigh" });
  expect(body.roles.find((role) => role.id === "builder")?.variants?.["apply-fixes"]).toEqual({ engine: "claude", model: "sonnet", effort: "low" });
  const stored = loadRoleOverrides();
  expect(stored).toEqual({
    schemaVersion: 2,
    overrides: {
      reviewer: { promptScaffold: "Custom reviewer scaffold", config: { engine: "claude", model: "opus", effort: "xhigh" } },
      builder: { variants: { "apply-fixes": { engine: "claude", model: "sonnet", effort: "low" } } },
    },
  });

  /* Resetting drops the rows back to the shipped value, and a file without
     variants is written as schema 1 again. */
  const reset = await put({ overrides: { builder: { variants: { "apply-fixes": null } }, reviewer: { config: null } } });
  expect(reset.status).toBe(200);
  expect(loadRoleOverrides()).toEqual({ schemaVersion: 1, overrides: { reviewer: { promptScaffold: "Custom reviewer scaffold" } } });
});

test("PUT refuses a stale catalog revision before it writes a newer mapping", async () => {
  const initial = await (await getRoles()).json() as Catalog & { revision: string };
  const first = await put({
    expectedRevision: initial.revision,
    overrides: { builder: { variants: { frontend: { engine: "claude", model: "sonnet", effort: "high" } } } },
  });
  expect(first.status).toBe(200);
  const current = await first.json() as Catalog & { revision: string };
  expect(current.revision).not.toBe(initial.revision);

  const stale = await put({
    expectedRevision: initial.revision,
    overrides: { reviewer: { config: { engine: "claude", model: "opus", effort: "xhigh" } } },
  });
  expect(stale.status).toBe(409);
  expect((await stale.json() as { revision: string }).revision).toBe(current.revision);
  expect(loadRoleOverrides()).toEqual({
    schemaVersion: 2,
    overrides: { builder: { variants: { frontend: { engine: "claude", model: "sonnet", effort: "high" } } } },
  });
});

test("PUT refuses a malformed body and an invalid runtime, and changes nothing", async () => {
  expect((await put({ overrides: { unknown: { config: null } } })).status).toBe(400);
  expect((await put({ overrides: { reviewer: { variants: { frontend: null } } } })).status).toBe(400);
  expect((await put({ overrides: { reviewer: { config: { engine: "claude", model: "opus" } } } })).status).toBe(400);
  const invalid = await put({ overrides: { reviewer: { config: { engine: "claude", model: "opus", effort: "ultra" } } } });
  expect(invalid.status).toBe(400);
  expect((await invalid.json() as { error: string }).error).toContain("effort for claude/opus must be one of");
  expect(hasRoleOverrides()).toBe(false);
});

/* docs/design/agent-prompt-contract.md §2.10 I: the product can put a role's
   shipped prompt back and nothing else; setting one stays outside it, and a
   row left with nothing is dropped. */
test("PUT restores a role's shipped prompt text and refuses to set one", async () => {
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, overrides: {
    deployer: { promptScaffold: "An install's own deployer text." },
    architect: { promptScaffold: "mine {{mode}}", config: { engine: "claude", model: "fable", effort: "high" } },
  } }));
  const before = await (await getRoles()).json() as Catalog;
  const deployer = before.roles.find((role) => role.id === "deployer")!;
  expect(deployer.promptScaffold).toBe("An install's own deployer text.");
  expect(deployer.shipped.promptScaffold).not.toBe(deployer.promptScaffold);

  const refused = await put({ overrides: { deployer: { promptScaffold: "Another text." } } });
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: string }).error).toBe("promptScaffold can only be reset to the shipped text");

  const restored = await put({ overrides: { deployer: { promptScaffold: null }, architect: { promptScaffold: null } } });
  expect(restored.status).toBe(200);
  const after = await restored.json() as Catalog;
  expect(after.roles.find((role) => role.id === "deployer")!.promptScaffold).toBe(deployer.shipped.promptScaffold!);
  expect(loadRoleOverrides()).toEqual({ schemaVersion: 1, overrides: {
    architect: { config: { engine: "claude", model: "fable", effort: "high" } },
  } });
});

/* A stored fix row is schema 4, so a build that predates the fix rows refuses
   the file instead of dropping the row. */
test("a stored fix row writes the file at schema 4", async () => {
  const row = { engine: "claude" as const, model: "opus", effort: "medium" };
  expect((await put({ overrides: { builder: { variants: { "frontend-fixes": row } } } })).status).toBe(200);
  expect(loadRoleOverrides()).toEqual({ schemaVersion: 4, overrides: { builder: { variants: { "frontend-fixes": row } } } });
});


test("role memory caps round trip through the mapping route and invalid writes preserve the row", async () => {
  const base = { engine: "codex", model: "gpt-6.1-sol", effort: "high" };
  const update = (cap: unknown) => put({ overrides: { builder: { config: { ...base, agentMemoryMaxBytes: cap } } } });
  expect((await update(6 * 2 ** 30)).status).toBe(200);
  const before = JSON.stringify(loadRoleOverrides());
  for (const invalid of [0, "8G", 2 ** 40 + 1, false, {}]) {
    expect((await update(invalid)).status).toBe(400);
    expect(JSON.stringify(loadRoleOverrides())).toBe(before);
  }
  expect((await update(null)).status).toBe(200);
  expect(loadRoleOverrides().overrides.builder?.config?.agentMemoryMaxBytes).toBeNull();
});

const auditFile = () => path.join(sandbox, "role-presets-audit.jsonl");
const auditLines = () => fs.existsSync(auditFile())
  ? fs.readFileSync(auditFile(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as RoleMappingAuditEntry)
  : [];
const AGY = { engine: "antigravity", model: "gemini-4-neon", effort: "high" };

test("PUT appends one audit record for the operator's write with each row's before and after", async () => {
  const initial = await (await getRoles()).json() as Catalog & { revision: string };
  const shipped = initial.roles.find((role) => role.id === "builder")!.config;
  const sonnet = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
  const response = await put({ expectedRevision: initial.revision, overrides: { builder: { config: sonnet } } });
  expect(response.status).toBe(200);
  const written = await response.json() as { revision: string };
  expect(auditLines()).toEqual([{
    at: expect.any(String),
    actor: { kind: "operator", conversationId: null, role: null, surface: "settings" },
    clientRequestId: null,
    revisionBefore: initial.revision,
    revisionAfter: written.revision,
    rows: [{ row: "builder", before: shipped, after: sonnet }],
  }]);
  /* A refused write leaves no record. */
  expect((await put({ expectedRevision: initial.revision, overrides: { builder: { config: null } } })).status).toBe(409);
  expect((await put({ overrides: { reviewer: { config: { engine: "claude", model: "opus", effort: "ultra" } } } })).status).toBe(400);
  expect(auditLines()).toHaveLength(1);
});

test("PUT refuses a write whose audit record cannot be stored and leaves the mapping as it was", async () => {
  const initial = await (await getRoles()).json() as Catalog & { revision: string };
  fs.mkdirSync(auditFile());
  const refused = await put({ overrides: { builder: { config: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" } } } });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "role_presets_audit_unavailable" });
  expect(hasRoleOverrides()).toBe(false);
  expect((await (await getRoles()).json() as { revision: string }).revision).toBe(initial.revision);
  fs.rmSync(auditFile(), { recursive: true });
  expect((await put({ overrides: { builder: { config: { engine: "claude", model: "claude-sonnet-5-5", effort: "high" } } } })).status).toBe(200);
  expect(auditLines()).toHaveLength(1);
});

test("PUT refuses a move onto Antigravity that is not confirmed row by row, and stores nothing", async () => {
  const initial = await (await getRoles()).json() as Catalog & { revision: string };
  const patch = { overrides: { builder: { config: AGY, variants: { frontend: AGY } } } };
  const unconfirmed = await put(patch);
  expect(unconfirmed.status).toBe(428);
  const body = await unconfirmed.json() as { code: string; rows: string[]; error: string };
  expect(body).toMatchObject({ code: "antigravity_unconfirmed", rows: ["builder", "builder:frontend"] });
  expect(body.error).toContain("Antigravity (Gemini)");
  /* Naming one row, an unrelated row or a non-list confirms nothing. */
  expect((await put({ ...patch, confirmAntigravity: ["builder"] })).status).toBe(428);
  expect((await put({ ...patch, confirmAntigravity: ["reviewer"] })).status).toBe(428);
  expect((await put({ ...patch, confirmAntigravity: "builder" })).status).toBe(400);
  expect((await put({ ...patch, confirmAntigravity: [7] })).status).toBe(400);
  expect(hasRoleOverrides()).toBe(false);
  expect((await (await getRoles()).json() as { revision: string }).revision).toBe(initial.revision);
  expect(auditLines()).toEqual([]);

  const confirmed = await put({ ...patch, confirmAntigravity: ["builder", "builder:frontend"] });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json() as Catalog).roles.find((role) => role.id === "builder")!.config).toEqual(AGY);
  expect(auditLines()).toMatchObject([{ antigravityMoves: ["builder", "builder:frontend"] }]);
});

test("PUT keeps a row that is already on Antigravity changeable and lets it go without a confirmation; Claude and Codex moves need none", async () => {
  expect((await put({ overrides: { maintainer: { config: AGY } }, confirmAntigravity: ["maintainer"] })).status).toBe(200);
  expect((await put({ overrides: { maintainer: { config: { ...AGY, effort: "medium" } } } })).status).toBe(200);
  expect((await put({ overrides: { maintainer: { config: { engine: "claude", model: "opus", effort: "high" } } } })).status).toBe(200);
  expect((await put({ overrides: { maintainer: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "high" } }, reviewer: { config: { engine: "claude", model: "opus", effort: "high" } } } })).status).toBe(200);
  expect(auditLines().map((line) => line.antigravityMoves)).toEqual([["maintainer"], undefined, undefined, undefined]);
});

test("a project's rows are read and written apart from the machine's, with an end date, and cleared", async () => {
  const get = async (project?: string) => (await GET(new NextRequest(`http://127.0.0.1/api/roles${project ? `?project=${project}` : ""}`))).json() as Promise<Catalog & { project?: string; projectRows?: Record<string, { until: string | null }>; revision: string }>;
  const config = { engine: "claude", model: "opus", effort: "high" };
  const builder = (catalog: Catalog) => catalog.roles.find((role) => role.id === "builder")!;
  const machine = builder(await get()).config;
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const written = await put({ project: "atlas", until, overrides: { builder: { config } } });
  expect(written.status).toBe(200);
  const answer = await written.json() as Awaited<ReturnType<typeof get>>;
  expect(answer).toMatchObject({ project: "atlas", projectRows: { builder: { until } } });
  /* What the row is over is the machine's value, so a screen can say how the project differs. */
  expect(builder(answer)).toMatchObject({ config, shipped: { config: machine } });
  expect(builder(await get("atlas")).config).toEqual(config);
  expect(builder(await get()).config).toEqual(machine);
  expect(await get()).not.toHaveProperty("projectRows");
  expect(hasRoleOverrides()).toBe(false);
  expect(auditLines()).toMatchObject([{ project: "atlas", actor: { kind: "operator" }, rows: [{ row: "builder" }] }]);

  const cleared = await put({ project: "atlas", overrides: { builder: { config: null } } });
  expect(await cleared.json()).toMatchObject({ projectRows: {} });
  expect(builder(await get("atlas")).config).toEqual(machine);

  for (const refused of [{ project: "" }, { project: 7 }, { project: "atlas", until: "soon" }, { project: "atlas", until: "2020-01-01T00:00:00.000Z" }, { until }]) {
    expect((await put({ ...refused, overrides: { builder: { config } } })).status).toBe(400);
  }
  expect((await put({ project: "atlas", overrides: { builder: { config: AGY } } })).status).toBe(428);
  expect(builder(await get("atlas")).config).toEqual(machine);
});

test("the machine's engine lock refuses a project row on another engine, and a project cannot set a lock", async () => {
  const codex = { engine: "codex", model: "gpt-6.1-sol", effort: "high" } as const;
  const claude = { engine: "claude", model: "opus", effort: "high" } as const;
  const write = (change: unknown) => put({ project: "atlas", overrides: { "visual-critic": change } });
  expect((await write({ engineLock: "claude" })).status).toBe(400);
  expect((await write({ config: codex })).status).toBe(200);
  expect((await write({ config: null })).status).toBe(200);
  expect((await put({ overrides: { "visual-critic": { engineLock: "claude" } } })).status).toBe(200);
  const refused = await write({ config: codex });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: "visual-critic runs on claude only" });
  expect((await write({ config: claude })).status).toBe(200);
});
