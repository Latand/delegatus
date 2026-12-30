import { expect, test } from "bun:test";

import {
  CODEX_ASTRA_MODEL,
  CODEX_GPT63_ASTRA_MODEL,
  CODEX_GPT62_SOL_MODEL,
  CODEX_GPT62_ASTRA_MODEL,
  CODEX_GPT61_SOL_MODEL,
  CODEX_GPT61_TERRA_MODEL,
  launchModelIds,
  CODEX_GPT6_LUNA_MODEL,
  CODEX_GPT6_SOL_MODEL,
  CODEX_SOL_MODEL,
  CODEX_TERRA_MODEL,
  CODEX_LUNA_MODEL,
  codexModelSupportsImages,
  defaultModelFor,
  claudeCatalogModelId,
  claudePinnedModelId,
  CLAUDE_ALIAS_RELEASES,
  ENGINE_MODELS,
  modelDisplayName,
  modelFromBody,
  normalizeClaudeLaunchModel,
  validateLaunchModel, listedModels, claudeSpawnTier, claudeTierDisplayName } from "./models";

test("the model catalog exposes Opus 5.6 and GPT-6.1-Sol as launch defaults while retaining the catalogue", () => {
  expect(ENGINE_MODELS.claude[0]).toEqual({ id: "claude-opus-5-6", label: "Opus 5.6", shortLabel: "Opus 5.6", use: "review" });
  expect(ENGINE_MODELS.claude[1]).toEqual({ id: "claude-sonnet-5-6", label: "Sonnet 5.6", shortLabel: "Sonnet 5.6", use: "implement" });
  expect(ENGINE_MODELS.codex).toEqual([
    { id: CODEX_GPT63_ASTRA_MODEL, label: "GPT-6.3-Astra", shortLabel: "6.3-Astra", use: "review" },
    { id: CODEX_GPT62_SOL_MODEL, label: "GPT-6.2-Sol", shortLabel: "6.2-Sol", use: "review" },
    { id: CODEX_GPT62_ASTRA_MODEL, label: "GPT-6.2-Astra", shortLabel: "6.2-Astra", use: "review" },
    { id: CODEX_ASTRA_MODEL, label: "GPT-6-Astra", shortLabel: "6-Astra", use: "review" },
    { id: CODEX_GPT61_SOL_MODEL, label: "GPT-6.1-Sol", shortLabel: "6.1-Sol", use: "review" },
    { id: CODEX_GPT61_TERRA_MODEL, label: "GPT-6.1-Terra", shortLabel: "6.1-Terra", use: "implement" },
    { id: CODEX_GPT6_LUNA_MODEL, label: "GPT-6-Luna", shortLabel: "6-Luna", use: "general" },
    { id: CODEX_GPT6_SOL_MODEL, label: "GPT-6-Sol", shortLabel: "6-Sol", use: "review", retired: true },
    { id: CODEX_SOL_MODEL, label: "GPT-5.6-Sol", shortLabel: "5.6-Sol", use: "review", retired: true },
    { id: CODEX_TERRA_MODEL, label: "GPT-5.6-Terra", shortLabel: "5.6-Terra", use: "implement", retired: true },
    { id: CODEX_LUNA_MODEL, label: "GPT-5.6-Luna", shortLabel: "5.6-Luna", use: "general", retired: true },
  ]);
  expect(defaultModelFor("codex")).toBe(CODEX_GPT61_SOL_MODEL);
  expect(defaultModelFor("claude")).toBe("claude-opus-5-6");
});

test("GPT-6-Astra is launchable and takes image input, and Sol keeps both", () => {
  expect(validateLaunchModel("codex", CODEX_ASTRA_MODEL)).toEqual({ model: CODEX_ASTRA_MODEL });
  expect(codexModelSupportsImages(CODEX_ASTRA_MODEL)).toBeTrue();
  // Astra is an addition: Sol stays in the catalog and keeps its modalities.
  expect(validateLaunchModel("codex", CODEX_SOL_MODEL)).toEqual({ model: CODEX_SOL_MODEL });
  expect(codexModelSupportsImages(CODEX_SOL_MODEL)).toBeTrue();
});

test("GPT-6-Sol and GPT-6-Luna are launchable and take image input", () => {
  expect(CODEX_GPT6_SOL_MODEL).toBe("gpt-6-sol");
  expect(CODEX_GPT6_LUNA_MODEL).toBe("gpt-6-luna");
  for (const model of [CODEX_GPT6_SOL_MODEL, CODEX_GPT6_LUNA_MODEL]) {
    expect(validateLaunchModel("codex", model)).toEqual({ model });
    expect(codexModelSupportsImages(model)).toBeTrue();
  }
});

test("GPT-6.1-Sol is launchable, takes image input and follows the GPT-6.2 additions and Astra", () => {
  expect(CODEX_GPT61_SOL_MODEL).toBe("gpt-6.1-sol");
  expect(validateLaunchModel("codex", CODEX_GPT61_SOL_MODEL)).toEqual({ model: CODEX_GPT61_SOL_MODEL });
  expect(codexModelSupportsImages(CODEX_GPT61_SOL_MODEL)).toBeTrue();
  expect(ENGINE_MODELS.codex.map((option) => option.id).slice(0, 6)).toEqual([CODEX_GPT63_ASTRA_MODEL, CODEX_GPT62_SOL_MODEL, CODEX_GPT62_ASTRA_MODEL, CODEX_ASTRA_MODEL, CODEX_GPT61_SOL_MODEL, CODEX_GPT61_TERRA_MODEL]);
  // Catalogue order does not determine the shipped launch fallback.
  expect(defaultModelFor("codex")).toBe(CODEX_GPT61_SOL_MODEL);
});

test("spawn model validation accepts CLI ids and rejects control characters", () => {
  expect(modelFromBody({ model: " gpt-5.6-terra " })).toEqual({ model: CODEX_TERRA_MODEL });
  expect(modelFromBody({})).toEqual({ model: null });
  expect(modelFromBody({ model: "terra\n--help" }).error).toBeDefined();
});

test("explicit launch models are admitted only from the selected engine catalog", () => {
  expect(validateLaunchModel("codex", CODEX_TERRA_MODEL)).toEqual({ model: CODEX_TERRA_MODEL });
  expect(validateLaunchModel("codex", "gpt-5.6-codex")).toEqual({
    error: `invalid codex model id "gpt-5.6-codex"; valid codex model ids: ${launchModelIds("codex").join(", ")}`,
  });
  expect(validateLaunchModel("claude", "claude-fable-5")).toEqual({
    error: `invalid claude model id "claude-fable-5"; valid claude model ids: ${ENGINE_MODELS.claude.map((option) => option.id).join(", ")}`,
  });
});

test("Claude transcript model families normalize to stable launch aliases", () => {
  expect(normalizeClaudeLaunchModel("fable")).toBe("fable");
  expect(normalizeClaudeLaunchModel("claude-fable")).toBe("fable");
  expect(normalizeClaudeLaunchModel("fable-20260701")).toBe("fable");
  expect(normalizeClaudeLaunchModel("claude-opus-4-8-20260630")).toBe("opus");
  expect(normalizeClaudeLaunchModel("claude-sonnet-5-20260701")).toBe("sonnet");
  expect(normalizeClaudeLaunchModel("claude-3-5-haiku-20241022")).toBe("haiku");
});

test("Opus 5.5 transcripts, 1M and provider ids included, resume on the opus family", () => {
  for (const model of ["claude-opus-5-5", "claude-opus-5-5[1m]", "us.anthropic.claude-opus-5-5", "anthropic.claude-opus-5-5", "claude-opus-5"]) {
    expect(normalizeClaudeLaunchModel(model)).toBe("opus");
    expect(claudeSpawnTier(model)).toBe("opus");
  }
});

test("a card names a Claude model by its CLI display name and leaves other ids as stored", () => {
  expect(modelDisplayName("claude", "opus-5-5")).toBe("Opus 5.5");
  expect(modelDisplayName("claude", "claude-opus-5-5")).toBe("Opus 5.5");
  expect(modelDisplayName("claude", "opus-5-5[1m]")).toBe("Opus 5.5 (1M)");
  // An Opus 5 conversation keeps reading as Opus 5.
  expect(modelDisplayName("claude", "opus-5")).toBe("Opus 5");
  expect(modelDisplayName("claude", "fable-5-1")).toBe("Fable 5.1");
  expect(modelDisplayName("claude", "fable-5-2")).toBe("Fable 5.2");
  expect(modelDisplayName("claude", "claude-fable-5-2")).toBe("Fable 5.2");
  expect(modelDisplayName("claude", "haiku-4-5")).toBe("Haiku 4.5");
  // The CLI names the `-0` releases without a minor version.
  expect(modelDisplayName("claude", "sonnet-4-0")).toBe("Sonnet 4");
  expect(modelDisplayName("claude", "opus-4-0")).toBe("Opus 4");
  expect(modelDisplayName("claude", "3-7-sonnet")).toBe("3-7-sonnet");
  expect(modelDisplayName("claude", "opus-next-9")).toBe("opus-next-9");
  expect(modelDisplayName("codex", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
});

test("a live conversation's launch alias reads like the resolved id its transcript records later", () => {
  expect(modelDisplayName("claude", "haiku")).toBe(modelDisplayName("claude", "haiku-5-5"));
  expect(modelDisplayName("claude", "haiku")).toBe("Haiku 5.5");
  expect(modelDisplayName("claude", "opus")).toBe("Opus 5.6");
  expect(modelDisplayName("claude", "sonnet")).toBe("Sonnet 5.6");
  /* `fable` names no release: it runs whatever the installed CLI resolves it to,
     so it reads as the family and a transcript's id names the release. */
  expect(modelDisplayName("claude", "fable")).toBe("Fable");
  expect(modelDisplayName("codex", "haiku")).toBe("haiku");
});

test("saved aliases stay selectable alongside their distinct 5.6 pins", () => {
  for (const alias of ["opus", "sonnet"] as const) {
    const release = `claude-${alias}-5-6`;
    const label = modelDisplayName("claude", release);
    expect(CLAUDE_ALIAS_RELEASES[alias]).toBe(release);
    const saved = listedModels("claude", alias);
    expect(saved.find(row => row.id === alias)?.label).toBe(`${label} (${alias})`);
    expect(saved.find(row => row.id === release)?.label).toBe(label);
    expect(listedModels("claude").some(row => row.id === alias)).toBeFalse();
    expect(listedModels("claude").filter(row => row.label === label).map(row => row.id)).toEqual([release]);
    const old = `claude-${alias}-5-5`;
    expect(claudePinnedModelId(old)).toBe(old);
    expect(validateLaunchModel("claude", old)).toEqual({ model: old });
  }
});

test("the fable alias names the release the installed CLI runs, and Fable 5.2 launches by its own id", () => {
  /* Claude Code 2.1.321's catalogue resolves `fable` to claude-fable-5-2; the
     2.1.318 catalogue resolves it to claude-fable-5-1 and lists no 5.2, yet a
     print-mode call with --model claude-fable-5-2 on 2.1.318 ran that model.
     The pinned row is how a fresh launch asks for Fable 5.2 on either. */
  expect(CLAUDE_ALIAS_RELEASES.fable).toBe("claude-fable-5-2");
  const catalogue318 = { fable: "claude-fable-5-1" };
  const launched = listedModels("claude").find((option) => option.label === "Fable 5.2")!;
  expect(launched.id).toBe("claude-fable-5-2");
  expect(launched.id).not.toBe(catalogue318.fable);
  expect(launched.id).not.toBe("fable");
  expect(ENGINE_MODELS.claude.find((option) => option.id === "fable")).toEqual({ id: "fable", label: "Fable", shortLabel: "Fable", use: "general", retired: true });
  expect(ENGINE_MODELS.claude.find((option) => option.id === "claude-fable-5-2")).toEqual({ id: "claude-fable-5-2", label: "Fable 5.2", shortLabel: "Fable 5.2", use: "general" });
  expect(ENGINE_MODELS.claude.find((option) => option.id === "claude-fable-5-1")).toEqual({
    id: "claude-fable-5-1", label: "Fable 5.1", shortLabel: "Fable 5.1", use: "general", retired: true,
  });
  expect(claudeCatalogModelId("claude-fable-5-1")).toBe("claude-fable-5-1");
  expect(claudeCatalogModelId("claude-fable-5-2")).toBe("claude-fable-5-2");
  expect(claudeCatalogModelId("claude-fable-5-2-20261109")).toBe("claude-fable-5-2");
  expect(claudeCatalogModelId("fable")).toBe("fable");
  expect(claudePinnedModelId("fable")).toBeNull();
  expect(claudePinnedModelId("claude-fable-5-2")).toBe("claude-fable-5-2");
  expect(validateLaunchModel("claude", "claude-fable-5-2")).toEqual({ model: "claude-fable-5-2" });
  expect(validateLaunchModel("claude", "claude-fable-5-1")).toEqual({ model: "claude-fable-5-1" });
  expect(validateLaunchModel("claude", "fable")).toEqual({ model: "fable" });
  expect(normalizeClaudeLaunchModel("claude-fable-5-2")).toBe("fable");
  expect(claudeSpawnTier("claude-fable-5-2")).toBe("fable");
  // Fresh menus offer the pinned Fable 5.2 row; the alias and 5.1 are listed only while current.
  expect(listedModels("claude").map((option) => option.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"]);
  expect(listedModels("claude", "claude-fable-5-1").map((option) => option.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-fable-5-1", "claude-haiku-5-5"]);
  expect(listedModels("claude", "fable").map((option) => option.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "fable", "claude-fable-5-2", "claude-haiku-5-5"]);
});

test("unknown or unsafe Claude transcript model ids omit the launch override", () => {
  expect(normalizeClaudeLaunchModel("mythos-1")).toBeNull();
  expect(normalizeClaudeLaunchModel("claude-opus\n--dangerously-skip-permissions")).toBeNull();
  expect(normalizeClaudeLaunchModel(" ")).toBeNull();
  expect(normalizeClaudeLaunchModel(null)).toBeNull();
});

test("a Claude spawn names the provider tier it draws on, and an unstated model the launch default (#1796)", () => {
  expect(claudeSpawnTier("unknown-model")).toBeNull();
  expect(claudeSpawnTier(null)).toBe("opus");
  expect(claudeSpawnTier(undefined)).toBe("opus");
  expect(claudeSpawnTier("fable")).toBe("fable");
  expect(claudeSpawnTier("claude-fable-5-1")).toBe("fable");
  expect(claudeSpawnTier("opus")).toBe("opus");
  expect(claudeSpawnTier("claude-opus-5")).toBe("opus");
  expect(claudeSpawnTier("sonnet")).toBe("sonnet");
  expect(claudeSpawnTier("claude-haiku-4-5-20251001")).toBe("haiku");
});

test("a provider tier bucket names its row by the tier, capitalised when unknown", () => {
  expect(claudeTierDisplayName("opus")).toBe("Opus");
  expect(claudeTierDisplayName("fable")).toBe("Fable");
  expect(claudeTierDisplayName("mythos")).toBe("Mythos");
  expect(claudeTierDisplayName("sonnet")).toBe("Sonnet");
  expect(claudeTierDisplayName("nova")).toBe("Nova");
});

test("the provider's own label names the row, and a codenamed bucket is never shown raw (#1839)", () => {
  // Several metered buckets arrive under codenames. The label the provider
  // sends is what the operator reads; without one the codename is spelled out
  // as words rather than handed over as a key.
  expect(claudeTierDisplayName("nimbus_quill", "Fable")).toBe("Fable");
  expect(claudeTierDisplayName("nimbus_quill")).toBe("Nimbus Quill");
  expect(claudeTierDisplayName("iguana_necktie")).toBe("Iguana Necktie");
  // An empty or blank label is no label: the tier key still names the row.
  expect(claudeTierDisplayName("opus", "   ")).toBe("Opus");
  expect(claudeTierDisplayName("opus", null)).toBe("Opus");
});

test("Claude Sonnet 5.5 is a pinned catalog row that launches and displays as Sonnet 5.5", () => {
  const ids = ENGINE_MODELS.claude.map((option) => option.id);
  expect(ids).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "opus", "claude-opus-5-5", "fable", "claude-fable-5-2", "claude-fable-5-1", "sonnet", "claude-sonnet-5-5", "haiku", "claude-haiku-5-5", "claude-haiku-4-5"]);
  /* Retired since Sonnet 5.6 shipped: saved pins keep launching and reading as 5.5. */
  expect(ENGINE_MODELS.claude.find((option) => option.id === "claude-sonnet-5-5")).toEqual({
    id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", shortLabel: "Sonnet 5.5", use: "implement", retired: true,
  });
  expect(validateLaunchModel("claude", "claude-opus-5-6")).toEqual({ model: "claude-opus-5-6" });
  expect(validateLaunchModel("claude", "claude-sonnet-5-6")).toEqual({ model: "claude-sonnet-5-6" });
  expect(claudeSpawnTier("claude-sonnet-5-6")).toBe("sonnet");
  expect(claudeSpawnTier("claude-opus-5-6")).toBe("opus");
  expect(validateLaunchModel("claude", "claude-sonnet-5-5")).toEqual({ model: "claude-sonnet-5-5" });
  expect(validateLaunchModel("claude", " claude-sonnet-5-5 ")).toEqual({ model: "claude-sonnet-5-5" });
  expect(modelDisplayName("claude", "claude-sonnet-5-5")).toBe("Sonnet 5.5");
  expect(modelDisplayName("claude", "sonnet-5-5")).toBe("Sonnet 5.5");
  expect(modelDisplayName("claude", "sonnet-5-5[1m]")).toBe("Sonnet 5.5 (1M)");
  expect(claudeSpawnTier("claude-sonnet-5-5")).toBe("sonnet");
});

test("claudeCatalogModelId keeps a pinned catalog id and folds every other id to its family", () => {
  expect(claudeCatalogModelId("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  expect(claudeCatalogModelId(" Claude-Sonnet-5-5 ")).toBe("claude-sonnet-5-5");
  expect(claudeCatalogModelId("claude-sonnet-5-5-20260928")).toBe("claude-sonnet-5-5");
  expect(claudeCatalogModelId("sonnet")).toBe("sonnet");
  expect(claudeCatalogModelId("claude-sonnet-5")).toBe("sonnet");
  expect(claudeCatalogModelId("claude-opus-5-5")).toBe("claude-opus-5-5");
  expect(claudeCatalogModelId("claude-opus-5-6-20261221")).toBe("claude-opus-5-6");
  expect(claudeCatalogModelId("gpt-5.6-sol")).toBeNull();
  expect(claudeCatalogModelId(null)).toBeNull();
  expect(claudeCatalogModelId(undefined)).toBeNull();
});

test("Haiku 5.5 and the previous Haiku launch with pinned ids and keep their display identities", () => {
  for (const [model, label, retired] of [["claude-haiku-5-5", "Haiku 5.5", false], ["claude-haiku-4-5", "Haiku 4.5", true]] as const) {
    expect(ENGINE_MODELS.claude.find((option) => option.id === model)).toEqual({ id: model, label, shortLabel: label, use: "general", ...(retired ? { retired } : {}) });
    expect(validateLaunchModel("claude", model)).toEqual({ model });
    expect(modelFromBody({ model })).toEqual({ model });
    expect(modelDisplayName("claude", model)).toBe(label);
    expect(claudeCatalogModelId(model)).toBe(model);
    expect(normalizeClaudeLaunchModel(model)).toBe("haiku");
    expect(claudeSpawnTier(model)).toBe("haiku");
  }
  expect(modelDisplayName("claude", "haiku-5-5")).toBe("Haiku 5.5");
  expect(modelDisplayName("claude", "haiku-5-5[1m]")).toBe("Haiku 5.5 (1M)");
  expect(claudeCatalogModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
});

test("Haiku 5.5 is listed once while the CLI alias stays a valid launch id", () => {
  expect(listedModels("claude").filter((option) => option.label === "Haiku 5.5").map((option) => option.id)).toEqual(["claude-haiku-5-5"]);
  expect(validateLaunchModel("claude", "haiku")).toEqual({ model: "haiku" });
  expect(validateLaunchModel("claude", "claude-haiku-5-5")).toEqual({ model: "claude-haiku-5-5" });
  /* A stored alias choice stays visible, standing in for the pinned row. */
  expect(listedModels("claude", "haiku").filter((option) => option.label === "Haiku 5.5").map((option) => option.id)).toEqual(["haiku"]);
  expect(modelDisplayName("claude", "haiku")).toBe("Haiku 5.5");
});

 test("reviewed Terra wire metadata admits launch and images alongside historical ids", () => {
  expect(validateLaunchModel("codex", CODEX_GPT61_TERRA_MODEL)).toEqual({ model: "gpt-6.1-terra" });
  expect(codexModelSupportsImages(CODEX_GPT61_TERRA_MODEL)).toBeTrue();
  expect(launchModelIds("codex")).toContain(CODEX_TERRA_MODEL);
  expect(validateLaunchModel("codex", "gpt-6.2-terra")).toHaveProperty("error");
  expect(codexModelSupportsImages("gpt-6.2-terra")).toBeFalse();
});

test("fresh menus offer only the current Codex choices and one Haiku 5.5 row", () => {
  expect(listedModels("codex").map((option) => option.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]);
  expect(listedModels("codex", "").map((option) => option.id)).toEqual(listedModels("codex").map((option) => option.id));
  expect(listedModels("claude").map((option) => option.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"]);
  // Every offered row launches and carries the effort ladder the backend admitted.
  for (const engine of ["claude", "codex"] as const) {
    for (const option of listedModels(engine)) expect(validateLaunchModel(engine, option.id)).toEqual({ model: option.id });
  }
});

test("a saved retired selection stays listed under its own label in its catalogue place", () => {
  for (const [engine, model, label] of [
    ["codex", CODEX_SOL_MODEL, "GPT-5.6-Sol"],
    ["codex", CODEX_TERRA_MODEL, "GPT-5.6-Terra"],
    ["codex", CODEX_LUNA_MODEL, "GPT-5.6-Luna"],
    ["codex", CODEX_GPT6_SOL_MODEL, "GPT-6-Sol"],
    ["claude", "claude-haiku-4-5", "Haiku 4.5"],
  ] as const) {
    const listed = listedModels(engine, model);
    expect(listed.filter((option) => option.retired).map((option) => [option.id, option.label])).toEqual([[model, label]]);
    expect(listed).toHaveLength(listedModels(engine).length + 1);
    // Saved values still launch, so retiring a row never rewrites a stored role, stage or resume value.
    expect(validateLaunchModel(engine, model)).toEqual({ model });
  }
  // A current choice changes nothing; whitespace around a stored value still names it.
  expect(listedModels("codex", CODEX_GPT61_TERRA_MODEL).map((option) => option.id)).toEqual(listedModels("codex").map((option) => option.id));
  expect(listedModels("codex", ` ${CODEX_GPT6_SOL_MODEL} `).map((option) => option.id)).toContain(CODEX_GPT6_SOL_MODEL);
});

test("several current choices keep each retired row and one row per Haiku release", () => {
  expect(listedModels("codex", [CODEX_GPT61_TERRA_MODEL, CODEX_SOL_MODEL, null, undefined]).map((option) => option.id))
    .toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", CODEX_SOL_MODEL]);
  // The drafted choice decides between the alias and its pinned row: never two Haiku 5.5 rows.
  const haikuRows = (current: string[]) => listedModels("claude", current).filter((option) => option.label === "Haiku 5.5").map((option) => option.id);
  expect(haikuRows(["claude-haiku-5-5", "haiku"])).toEqual(["claude-haiku-5-5"]);
  expect(haikuRows(["haiku", "claude-haiku-5-5"])).toEqual(["haiku"]);
  expect(haikuRows(["claude-haiku-4-5", "haiku"])).toEqual(["haiku"]);
  expect(listedModels("claude", ["claude-haiku-4-5", "haiku"]).map((option) => option.id)).toContain("claude-haiku-4-5");
});

for (const model of [CODEX_GPT63_ASTRA_MODEL, CODEX_GPT62_SOL_MODEL, CODEX_GPT62_ASTRA_MODEL]) {
  test(`${model} is offered, launchable and supports image input`, () => {
    expect(listedModels("codex").map(row => row.id)).toContain(model);
    expect(validateLaunchModel("codex", model)).toEqual({ model });
    expect(codexModelSupportsImages(model)).toBeTrue();
    expect(validateLaunchModel("claude", model)).toHaveProperty("error");
    expect(validateLaunchModel("codex", `${model}-unknown`)).toHaveProperty("error");
    expect(codexModelSupportsImages(`${model}-unknown`)).toBeFalse();
  });
}
