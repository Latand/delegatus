import { describe, expect, test } from "bun:test";

import { acceptsEffort, clampEffortToScale, effortAfterPersistent, effortMeter, effortScale, reasoningFromBody } from "./efforts";

describe("effortScale", () => {
  test("claude models all share the CLI scale low through max", () => {
    for (const model of ["fable-5", "opus-4-8", "sonnet-5", "haiku-4-5", "haiku", "claude-haiku-5-5", "haiku-5-5", null]) {
      expect(effortScale("claude", model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    }
  });

  test("codex gpt-5.6 sol/terra carry the max and ultra tiers", () => {
    expect(effortScale("codex", "gpt-5.6-sol")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(effortScale("codex", "gpt-5.6-terra")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("codex gpt-6-astra carries the max and ultra tiers", () => {
    expect(effortScale("codex", "gpt-6-astra")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("codex gpt-6-sol carries the max and ultra tiers", () => {
    expect(effortScale("codex", "gpt-6-sol")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("codex gpt-6.1-sol carries the max and ultra tiers", () => {
    expect(effortScale("codex", "gpt-6.1-sol")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("codex gpt-6-luna tops out at max and offers no ultra", () => {
    expect(effortScale("codex", "gpt-6-luna")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  test("other gpt-5.6 models top out at max", () => {
    expect(effortScale("codex", "gpt-5.6-luna")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortScale("codex", "gpt-5.6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  test("older and unknown codex models run the classic low through xhigh", () => {
    for (const model of ["gpt-5.5", "gpt-5.4-mini", "gpt-5.3-codex-spark", "codex-auto-review", null]) {
      expect(effortScale("codex", model)).toEqual(["low", "medium", "high", "xhigh"]);
    }
  });

  test("engines without a reasoning dial have no scale", () => {
    expect(effortScale("shell", null)).toBeNull();
  });
});

describe("effortMeter", () => {
  test("claude low is the single lowest bar of a five-slot meter", () => {
    expect(effortMeter("claude", "fable-5", "low")).toEqual({ level: 1, slots: 5 });
  });

  test("claude walks low through max onto 1..5", () => {
    expect(effortMeter("claude", "fable-5", "medium")).toEqual({ level: 2, slots: 5 });
    expect(effortMeter("claude", "opus-4-8", "high")).toEqual({ level: 3, slots: 5 });
    expect(effortMeter("claude", "sonnet-5", "xhigh")).toEqual({ level: 4, slots: 5 });
    expect(effortMeter("claude", "fable-5", "max")).toEqual({ level: 5, slots: 5 });
  });

  test("codex xhigh fills the whole meter on the classic four-tier models", () => {
    expect(effortMeter("codex", "gpt-5.5", "xhigh")).toEqual({ level: 4, slots: 4 });
    expect(effortMeter("codex", null, "xhigh")).toEqual({ level: 4, slots: 4 });
  });

  test("codex xhigh sits below max and ultra on gpt-5.6 sol/terra", () => {
    expect(effortMeter("codex", "gpt-5.6-sol", "xhigh")).toEqual({ level: 4, slots: 6 });
    expect(effortMeter("codex", "gpt-5.6-sol", "max")).toEqual({ level: 5, slots: 6 });
    expect(effortMeter("codex", "gpt-5.6-terra", "ultra")).toEqual({ level: 6, slots: 6 });
    expect(effortMeter("codex", "gpt-5.6-sol", "low")).toEqual({ level: 1, slots: 6 });
  });

  test("codex max and ultra sit at the top of the gpt-6-astra meter", () => {
    expect(effortMeter("codex", "gpt-6-astra", "max")).toEqual({ level: 5, slots: 6 });
    expect(effortMeter("codex", "gpt-6-astra", "ultra")).toEqual({ level: 6, slots: 6 });
  });

  test("recognized tiers outside the model's scale clamp to the nearest end", () => {
    // A legacy transcript recording `minimal` still shows the lowest bar.
    expect(effortMeter("codex", "gpt-5.5", "minimal")).toEqual({ level: 1, slots: 4 });
    // A tier above the known scale appears at the top.
    expect(effortMeter("codex", "gpt-5.5", "max")).toEqual({ level: 4, slots: 4 });
    expect(effortMeter("codex", "gpt-5.6-luna", "ultra")).toEqual({ level: 5, slots: 5 });
    expect(effortMeter("codex", "gpt-6-luna", "ultra")).toEqual({ level: 5, slots: 5 });
  });

  test("hides on unknown, absent, or unscaled input", () => {
    expect(effortMeter("claude", "fable-5", null)).toEqual({ level: 0, slots: 0 });
    expect(effortMeter("claude", "fable-5", undefined)).toEqual({ level: 0, slots: 0 });
    expect(effortMeter("codex", "gpt-5.6-sol", "")).toEqual({ level: 0, slots: 0 });
    expect(effortMeter("codex", "gpt-5.6-sol", "bogus")).toEqual({ level: 0, slots: 0 });
    expect(effortMeter("shell", null, "high")).toEqual({ level: 0, slots: 0 });
  });
});

test("spawn reasoning admits model-specific top tiers for Astra and both Sols", async () => {
  const { reasoningFromBody } = await import("./efforts");
  for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-5.6-sol"]) {
    for (const effort of ["max", "ultra"]) {
      expect(reasoningFromBody("codex", { model, effort })).toEqual({ effort, fast: null });
    }
  }
  expect(reasoningFromBody("codex", { model: "gpt-5.6-luna", effort: "ultra" }).error).toBeDefined();
  expect(reasoningFromBody("codex", { model: "gpt-6-luna", effort: "max" })).toEqual({ effort: "max", fast: null });
  expect(reasoningFromBody("codex", { model: "gpt-6-luna", effort: "ultra" }).error).toBeDefined();
});

test("Terra 6.1 exposes the observed six reasoning tiers", () => {
  expect(effortScale("codex", "gpt-6.1-terra")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  expect(clampEffortToScale("codex", "gpt-6.1-terra", "ultra")).toBe("ultra");
});

for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`${model} preserves its full existing Codex reasoning scale`, () => {
    const scale = ["low", "medium", "high", "xhigh", "max", "ultra"];
    expect(effortScale("codex", model)).toEqual(scale);
    for (const effort of scale) {
      expect(clampEffortToScale("codex", model, effort)).toBe(effort);
      expect(effortMeter("codex", model, effort)).toEqual({ level: scale.indexOf(effort) + 1, slots: 6 });
    }
  });
}

describe("persistent mode", () => {
  const others = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra", "gpt-5.5", null];

  test("is accepted on the model Codex lists it for and refused elsewhere by the model's name", () => {
    expect(acceptsEffort("codex", "gpt-6.3-astra", "persistent")).toBeTrue();
    expect(reasoningFromBody("codex", { model: "gpt-6.3-astra", effort: "persistent" })).toEqual({ effort: "persistent", fast: null });
    for (const model of others) {
      expect(acceptsEffort("codex", model, "persistent")).toBeFalse();
      expect(reasoningFromBody("codex", { model, effort: "persistent" })).toMatchObject({ effort: null, error: expect.stringContaining(model ?? "the default codex model") });
    }
    expect(acceptsEffort("claude", "opus", "persistent")).toBeFalse();
    expect(acceptsEffort("claude", "gpt-6.3-astra", "persistent")).toBeFalse();
  });

  test("is a mode off every ladder: no scale, meter or clamp reaches it", () => {
    for (const model of ["gpt-6.3-astra", ...others]) {
      expect(effortScale("codex", model)).not.toContain("persistent");
      for (const effort of ["none", "low", "ultra", "warp", "", null]) expect(clampEffortToScale("codex", model, effort)).not.toBe("persistent");
    }
    expect(effortMeter("codex", "gpt-6.3-astra", "persistent")).toEqual({ level: 0, slots: 0 });
  });

  test("a move to a model or engine without it lands on an ordinary effort", () => {
    expect(clampEffortToScale("codex", "gpt-6.3-astra", "persistent")).toBe("persistent");
    expect(clampEffortToScale("codex", "gpt-6.2-sol", "persistent")).toBe("high");
    expect(clampEffortToScale("claude", "opus", "persistent")).toBe("high");
    const scale = effortScale("codex", "gpt-6.3-astra")!;
    expect(effortAfterPersistent(scale, "xhigh")).toBe("xhigh");
    expect(effortAfterPersistent(scale, null)).toBe("high");
    expect(effortAfterPersistent(["medium"], "xhigh")).toBe("medium");
  });
});
