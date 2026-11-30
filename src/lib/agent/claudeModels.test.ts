import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CLAUDE_MODEL_CATALOG_STALE_MS,
  claudeModelCatalogFor,
  claudeProviderCatalogFor,
  claudeProviderLaunchModel,
  PROVIDER_MODELS_FILE,
  recordClaudeProviderModels,
  claudeModelsFromInitialize,
  probeClaudeModels,
  recordClaudeModelCatalog,
  registerStoredClaudeModelCatalogs,
  storedClaudeModelCatalog,
} from "./claudeModels";
import { ENGINE_MODELS, listedModels, registerClaudeModelCatalog, validateLaunchModel } from "./models";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-models-"));
const previous = process.env.LLV_STATE_DIR;
let run = 0;
beforeEach(() => {
  run += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `run-${run}`, "state");
});
afterEach(() => registerClaudeModelCatalog([]));
afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/* The shape Claude Code 2.1.332 answers `initialize` with (trimmed). */
const INITIALIZE_MODELS = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks" },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks" },
  { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "Fable 5.2 · Most capable for your hardest and longest-running tasks" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "Sonnet 5.5 · Efficient for routine tasks" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5 · Fastest for quick answers" },
];

test("the initialize model list becomes picker rows named by release, without the default row", () => {
  expect(claudeModelsFromInitialize(INITIALIZE_MODELS)).toEqual([
    { id: "opus", label: "Opus 5.5", shortLabel: "Opus 5.5" },
    { id: "claude-fable-5-2[1m]", label: "Fable 5.2 (1M)", shortLabel: "Fable 5.2" },
    { id: "sonnet", label: "Sonnet 5.5", shortLabel: "Sonnet 5.5" },
    { id: "haiku", label: "Haiku 5.5", shortLabel: "Haiku 5.5" },
  ]);
});

test("unsafe, duplicate and malformed rows are dropped, and a missing description falls back to the display name", () => {
  expect(claudeModelsFromInitialize([
    { value: "opus\n--help", displayName: "Opus" },
    { value: "$(id)", displayName: "Shell" },
    { value: "opusplan", displayName: "Opus Plan" },
    { value: "opusplan", displayName: "Again" },
    "sonnet",
    null,
  ])).toEqual([{ id: "opusplan", label: "Opus Plan", shortLabel: "Opus Plan" }]);
  expect(claudeModelsFromInitialize(undefined)).toEqual([]);
  expect(claudeModelsFromInitialize({ models: [] })).toEqual([]);
});

test("a recorded list is kept per account, offered by the pickers and admitted at launch", () => {
  expect(validateLaunchModel("claude", "claude-fable-5-2[1m]")).toHaveProperty("error");
  recordClaudeModelCatalog("/srv/accounts/main", INITIALIZE_MODELS, new Date("2026-11-30T10:00:00Z"));
  expect(storedClaudeModelCatalog("/srv/accounts/main")?.models.map((model) => model.id)).toEqual(["opus", "claude-fable-5-2[1m]", "sonnet", "haiku"]);
  expect(listedModels("claude").map((option) => option.id)).toEqual(["opus", "claude-fable-5-2[1m]", "sonnet", "haiku"]);
  expect(validateLaunchModel("claude", "claude-fable-5-2[1m]")).toEqual({ model: "claude-fable-5-2[1m]" });
  /* A reviewed row the CLI no longer lists still launches and keeps its label for a saved choice. */
  expect(validateLaunchModel("claude", "claude-haiku-4-5")).toEqual({ model: "claude-haiku-4-5" });
  expect(listedModels("claude", "claude-sonnet-5-5").map((option) => option.id)).toContain("claude-sonnet-5-5");
  expect(ENGINE_MODELS.claude.find((option) => option.id === "claude-sonnet-5-5")?.label).toBe("Claude Sonnet 5.5");
});

test("an answer with no usable rows keeps the stored list", () => {
  recordClaudeModelCatalog("/srv/accounts/main", INITIALIZE_MODELS);
  expect(recordClaudeModelCatalog("/srv/accounts/main", [])).toBeNull();
  expect(storedClaudeModelCatalog("/srv/accounts/main")?.models).toHaveLength(4);
});

test("a process that starts later installs every stored account's models", () => {
  recordClaudeModelCatalog("/srv/accounts/main", INITIALIZE_MODELS.slice(0, 2), new Date("2026-11-30T09:00:00Z"));
  recordClaudeModelCatalog("/srv/accounts/team", [{ value: "claude-mythos-5-2", displayName: "Mythos", description: "Mythos 5.2 · Research preview" }], new Date("2026-11-30T10:00:00Z"));
  registerClaudeModelCatalog([]);
  expect(listedModels("claude").map((option) => option.id)).toContain("claude-fable-5-2");
  registerStoredClaudeModelCatalogs();
  expect(listedModels("claude").map((option) => option.id)).toEqual(["claude-mythos-5-2", "opus"]);
});

test("a picker reads a stored list at once and refreshes a stale one in the background", async () => {
  let probes = 0;
  const probe = async () => { probes += 1; return INITIALIZE_MODELS; };
  const env = {} as NodeJS.ProcessEnv;
  const first = await claudeModelCatalogFor("/srv/accounts/main", env, { probe });
  expect(first?.models).toHaveLength(4);
  expect(probes).toBe(1);
  const fresh = await claudeModelCatalogFor("/srv/accounts/main", env, { probe });
  expect(fresh?.capturedAt).toBe(first?.capturedAt);
  expect(probes).toBe(1);
  await claudeModelCatalogFor("/srv/accounts/main", env, { probe, now: Date.now() + CLAUDE_MODEL_CATALOG_STALE_MS + 1 });
  expect(probes).toBe(2);
});

test("a failed read leaves the pickers on the reviewed rows", async () => {
  const catalog = await claudeModelCatalogFor("/srv/accounts/main", {} as NodeJS.ProcessEnv, { probe: async () => { throw new Error("offline"); } });
  expect(catalog).toBeNull();
  expect(listedModels("claude").map((option) => option.id)).toEqual(["opus", "claude-fable-5-2", "sonnet", "claude-sonnet-5-5", "claude-haiku-5-5"]);
});

test("the probe sends one initialize request and reads the models from its answer", async () => {
  const bin = path.join(sandbox, `fake-claude-${run}`);
  const seen = path.join(sandbox, `seen-${run}.txt`);
  fs.writeFileSync(bin, `#!/usr/bin/env bun
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(seen)}, process.argv.slice(2).join(" "));
for await (const line of console) {
  const frame = JSON.parse(line);
  if (frame.type !== "control_request" || frame.request.subtype !== "initialize") continue;
  console.log(JSON.stringify({ type: "system", subtype: "noise" }));
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { models: ${JSON.stringify(INITIALIZE_MODELS)} } } }));
}
`, { mode: 0o700 });
  const models = await probeClaudeModels({ binary: bin, env: { ...process.env }, timeoutMs: 10_000 });
  expect(claudeModelsFromInitialize(models).map((model) => model.id)).toEqual(["opus", "claude-fable-5-2[1m]", "sonnet", "haiku"]);
  expect(fs.readFileSync(seen, "utf8")).toContain("--no-session-persistence");
});

const PROVIDER = { model: "model-large", smallFastModel: "model-small" };

function providerHome(): string {
  const home = path.join(sandbox, `provider-home-${run}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

test("a provider account's endpoint models are offered with its configured models first and handed to its launcher", () => {
  const home = providerHome();
  const catalog = recordClaudeProviderModels(home, PROVIDER, ["model-other", "model-large", "bad\nid", "vendor/model:free"]);
  expect(catalog.models.map((model) => model.id)).toEqual(["model-large", "model-small", "model-other", "vendor/model:free"]);
  /* The stored list reads back whole, provider spellings included. */
  expect(storedClaudeModelCatalog(home)?.models.map((model) => model.id)).toEqual(["model-large", "model-small", "model-other", "vendor/model:free"]);
  expect(claudeProviderLaunchModel(home, PROVIDER, "vendor/model:free")).toBe("vendor/model:free");
  expect(catalog.provider).toBe(true);
  const file = path.join(home, PROVIDER_MODELS_FILE);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(["model-large", "model-small", "model-other", "vendor/model:free"]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(validateLaunchModel("claude", "model-other")).toEqual({ model: "model-other" });
});

test("a provider launch runs a listed model as itself and anything else as its configured model", () => {
  const home = providerHome();
  expect(claudeProviderLaunchModel(home, PROVIDER, "model-other")).toBe("model-large");
  recordClaudeProviderModels(home, PROVIDER, ["model-other"]);
  expect(claudeProviderLaunchModel(home, PROVIDER, "model-other")).toBe("model-other");
  expect(claudeProviderLaunchModel(home, PROVIDER, "model-small")).toBe("model-small");
  expect(claudeProviderLaunchModel(home, PROVIDER, "haiku")).toBe("model-small");
  expect(claudeProviderLaunchModel(home, PROVIDER, "opus")).toBe("model-large");
  expect(claudeProviderLaunchModel(home, PROVIDER, null)).toBe("model-large");
  expect(claudeProviderLaunchModel(home, { model: "model-large", smallFastModel: null }, "haiku")).toBe("model-large");
});

test("a provider catalogue is read again when stale or when the configured model changed, and survives a failed read", async () => {
  const home = providerHome();
  let reads = 0;
  const list = async () => { reads += 1; return ["model-other"]; };
  await claudeProviderCatalogFor(home, PROVIDER, list);
  await claudeProviderCatalogFor(home, PROVIDER, list);
  expect(reads).toBe(1);
  await claudeProviderCatalogFor(home, PROVIDER, list, Date.now() + CLAUDE_MODEL_CATALOG_STALE_MS + 1);
  expect(reads).toBe(2);
  const changed = await claudeProviderCatalogFor(home, { model: "model-other", smallFastModel: null }, list);
  expect(reads).toBe(3);
  expect(changed.models.map((model) => model.id)).toEqual(["model-other"]);
  const kept = await claudeProviderCatalogFor(home, PROVIDER, async () => { throw new Error("offline"); });
  expect(kept.models.map((model) => model.id)).toEqual(["model-other"]);
  /* With nothing stored, a failed read still offers the configured models. */
  const other = fs.mkdtempSync(path.join(sandbox, "provider-other-"));
  const first = await claudeProviderCatalogFor(other, PROVIDER, async () => { throw new Error("offline"); });
  expect(first.models.map((model) => model.id)).toEqual(["model-large", "model-small"]);
});

test("a probe that never answers times out", async () => {
  const bin = path.join(sandbox, `silent-claude-${run}`);
  /* A child of its own that outlives the CLI unless the whole group stops. */
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 30 &\nwait\n", { mode: 0o700 });
  await expect(probeClaudeModels({ binary: bin, env: { ...process.env }, timeoutMs: 300 })).rejects.toThrow("timed out");
});
