import { expect, test } from "bun:test";
import { codexTurnProfile } from "./codexTurnProfile";
const catalog = { data: [{ id: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
test("normal turns preserve model, effort, sticky and one-turn service tier provenance", () => {
  expect(codexTurnProfile({ model: "model-a", effort: "high", serviceTier: "default", serviceTierForTurn: "priority" }, {}, catalog))
    .toEqual({ model: "model-a", effort: "high", serviceTier: "default", serviceTierForTurn: "priority" });
  expect(codexTurnProfile({ serviceTier: null, serviceTierForTurn: null }, {}, catalog)).toEqual({ serviceTier: null, serviceTierForTurn: null });
  expect(codexTurnProfile({}, {}, catalog)).toEqual({});
  expect(codexTurnProfile({ fast: true }, {}, catalog)).toEqual({ serviceTierForTurn: "priority" });
});
test("invalid explicit profiles fail without a model or effort fallback", () => {
  expect(() => codexTurnProfile({ model: "missing" }, {}, catalog)).toThrow("model catalog");
  expect(() => codexTurnProfile({ effort: "warp" }, {}, catalog)).toThrow("effort is invalid");
  expect(() => codexTurnProfile({ effort: "low" }, {}, catalog)).toThrow("unavailable for this model");
  expect(() => codexTurnProfile({ serviceTier: "unsupported" }, {}, catalog)).toThrow("service tier is invalid");
});

test("thread tier persists exactly and the live catalog fails closed", async () => {
  const { launchServiceTier, assertCatalogOffersTier } = await import("./codexTurnProfile");
  expect(launchServiceTier({ fast: true, serviceTier: "ultrafast" })).toBe("ultrafast");
  expect(launchServiceTier({ fast: true })).toBe("priority");
  expect(launchServiceTier({ fast: false })).toBeUndefined();
  expect(launchServiceTier({ fast: false, serviceTier: "standard" })).toBe("default");
  const tiers = { data: [{ id: "gpt-6-astra", serviceTiers: [{ id: "priority" }, { id: "ultrafast" }] }] };
  expect(() => assertCatalogOffersTier(tiers, "gpt-6-astra", "ultrafast")).not.toThrow();
  expect(() => assertCatalogOffersTier(tiers, "gpt-6-astra", "warp")).toThrow("priority, ultrafast");
  expect(() => assertCatalogOffersTier(null, "gpt-6-astra", "ultrafast")).toThrow("catalog unavailable");
  expect(() => assertCatalogOffersTier(null, "gpt-6-astra", "default")).not.toThrow();
});


test("live tier refusal names the selected model, account and other models offering the tier", async () => {
  const { assertCatalogOffersTier } = await import("./codexTurnProfile");
  const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
  const account = createManagedCodexAccount("account A");
  const catalog = { data: [
    { id: "gpt-6-luna", isDefault: true, serviceTiers: [{ id: "priority" }] },
    { id: "gpt-6.1-sol", serviceTiers: [{ id: "ultrafast" }] },
  ] };
  expect(() => assertCatalogOffersTier(catalog, undefined, "ultrafast", account.home))
    .toThrow(`selected account "${account.id}": account "account A" (${account.id}): gpt-6-luna offered: priority; ultrafast offered for other models on this account: gpt-6.1-sol`);
  expect(() => assertCatalogOffersTier(catalog, "gpt-6.1-sol", "ultrafast", account.home)).not.toThrow();
});

test("a message profile does not mutate the next message defaults", () => {
  const defaults = { model: "model-a", effort: "high" };
  expect(codexTurnProfile({ model: "model-a", effort: "high", serviceTierForTurn: "priority" }, defaults, catalog)).toMatchObject({ serviceTierForTurn: "priority" });
  expect(codexTurnProfile(undefined, defaults, catalog)).toEqual({ effort: "high" });
  expect(defaults).toEqual({ model: "model-a", effort: "high" });
});

for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`${model} forwards every advertised effort to the structured turn`, () => {
    const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
    const models = { data: [{ id: model, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })) }] };
    for (const effort of efforts) expect(codexTurnProfile({ model, effort }, {}, models)).toEqual({ model, effort });
    expect(() => codexTurnProfile({ model, effort: "unknown" }, {}, models)).toThrow("effort is invalid");
    expect(() => codexTurnProfile({ model, effort: "ultra" }, {}, { data: [{ id: model, supportedReasoningEfforts: [] }] })).toThrow("unavailable for this model");
  });
}

test("a turn runs in persistent mode only while the live catalog lists it, chosen for the turn or at launch", () => {
  const listed = { data: [{ id: "gpt-6.3-astra", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "persistent" }] }] };
  const older = { data: [{ id: "gpt-6.3-astra", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
  const model = "gpt-6.3-astra";
  expect(codexTurnProfile({ effort: "persistent" }, { model }, listed)).toEqual({ effort: "persistent" });
  expect(codexTurnProfile(undefined, { model, effort: "persistent" }, listed)).toEqual({ effort: "persistent" });
  // An explicit effort for the next turn leaves the mode.
  expect(codexTurnProfile({ effort: "high" }, { model, effort: "persistent" }, listed)).toEqual({ effort: "high" });
  const sol = { data: [...older.data, { id: "gpt-6.1-sol", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
  for (const [settings, defaults, catalog, named] of [
    [undefined, { model, effort: "persistent" }, older, model],
    [undefined, { model, effort: "persistent" }, null, model],
    [{ effort: "persistent" }, { model }, older, model],
    [{ effort: "persistent" }, { model }, null, model],
    [{ model: "gpt-6.1-sol", effort: "persistent" }, { model }, sol, "gpt-6.1-sol"],
    // Neither names a model: the account's own default is the one refused.
    [{ effort: "persistent" }, {}, sol, "gpt-6.1-sol"],
    [undefined, { effort: "persistent" }, sol, "gpt-6.1-sol"],
  ] as const) expect(() => codexTurnProfile(settings, defaults, catalog)).toThrow(`persistent mode is not available for ${named}`);
});

test("a thread's own persistent default is not a choice, and a resumed model applies once", () => {
  const model = "gpt-6.3-astra";
  const listed = { data: [{ id: model, supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "persistent" }] }] };
  expect(codexTurnProfile(undefined, { model, threadEffort: "persistent" }, listed)).toEqual({ effort: "high" });
  expect(codexTurnProfile({ fast: true }, { model, threadEffort: "persistent" }, listed)).toMatchObject({ effort: "high" });
  expect(codexTurnProfile(undefined, { model, threadEffort: "xhigh" }, listed)).toEqual({});
  expect(codexTurnProfile(undefined, { model: "gpt-6.1-sol", replacesThreadModel: model, effort: "persistent" }, listed)).toEqual({ model, effort: "persistent" });
  // A launch model the live catalog does not know leaves the thread as it is.
  expect(codexTurnProfile(undefined, { model: "gpt-6.1-sol", replacesThreadModel: "gpt-unlisted", effort: "high" }, listed)).toEqual({ effort: "high" });
});
