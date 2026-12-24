import { expect, test } from "bun:test";
import { costByKind, costByModel, estimateCost, priceTier, PRICE_TABLE_DATE, pricingDateAt, tokenCost, tokenRate } from "./tokenPrices";
import { CLAUDE_ALIAS_RELEASES, ENGINE_MODELS, launchModelIds } from "@/lib/agent/models";
import estimates from "./usageEstimates.json";
import type { TokenCounts } from "./tokenUsage";

const million = (counts: Partial<TokenCounts>): TokenCounts => ({ input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, requests: 1, ...counts });

test("the table carries the date its rates were read", () => {
  expect(PRICE_TABLE_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test("Claude rates split five-minute and one-hour cache writes and use the model's own read rate", () => {
  // Opus 5.5: $4 input, $5 5-minute write, $8 1-hour write, $0.20 read, $20 output.
  const counts = million({ input: 1e6, cacheRead: 1e6, cacheWrite: 3e6, cacheWrite1h: 1e6, output: 1e6, reasoning: 5e5 });
  expect(tokenCost("claude-opus-5-5", "standard", counts)).toBeCloseTo(4 + 0.2 + 2 * 5 + 8 + 20, 6);
  // Fable 5.1 reads at 0.025× input; Sonnet 5.5 at 0.05×.
  expect(tokenRate("claude-fable-5-1", "standard")?.cacheRead).toBe(0.25);
  expect(tokenRate("claude-sonnet-5-5", "standard")?.cacheRead).toBe(0.1);
  expect(tokenRate("claude-haiku-4-5", "standard")?.cacheRead).toBeCloseTo(0.1, 9);
});

test("Fable 5.2 carries its own standard and fast rates", () => {
  // $8 input, $10 5-minute write, $16 1-hour write, $0.20 read, $40 output.
  expect(tokenRate("claude-fable-5-2", "standard")).toEqual({ input: 8, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16, output: 40 });
  // Fast mode: $16 input, $80 output, with the cache multipliers on top.
  expect(tokenRate("claude-fable-5-2", "fast")).toEqual({ input: 16, cacheRead: 0.4, cacheWrite: 20, cacheWrite1h: 32, output: 80 });
  // cacheWrite counts every write; cacheWrite1h is the one-hour share of it.
  const counts = million({ input: 1e6, cacheRead: 1e6, cacheWrite: 2e6, cacheWrite1h: 1e6, output: 1e6 });
  expect(tokenCost("claude-fable-5-2", "standard", counts)).toBeCloseTo(8 + 0.2 + 10 + 16 + 40, 6);
  // Fable 5.1 keeps its own, higher rates.
  expect(tokenRate("claude-fable-5-1", "standard")?.input).toBe(10);
  expect(tokenRate("claude-fable-5-1", "fast")).toBeNull();
});

test("every launch alias is priced as the release the installed CLI runs for it", () => {
  /* Claude Code 2.1.321 resolves `fable` to Fable 5.2; 2.1.318 resolved it to Fable 5.1, which keeps its own higher rates. */
  expect(tokenRate(CLAUDE_ALIAS_RELEASES.fable, "standard")?.input).toBe(8);
  expect(tokenRate("claude-fable-5-1", "standard")?.input).toBe(10);
  for (const [alias, release] of Object.entries(CLAUDE_ALIAS_RELEASES)) {
    const rate = tokenRate(release, "standard", "2026-12-20");
    expect(rate).not.toBeNull();
    expect(tokenRate(alias, "standard", "2026-12-20")).toEqual(rate);
  }
  expect(tokenRate("claude-opus-99", "standard")).toBeNull();
});

test("reasoning is part of output and never priced twice", () => {
  const plain = tokenCost("gpt-6.1-sol", null, million({ output: 1e6 }));
  const reasoned = tokenCost("gpt-6.1-sol", null, million({ output: 1e6, reasoning: 1e6 }));
  expect(plain).toBe(10);
  expect(reasoned).toBe(plain);
});

test("tiers map recorded speeds and service tiers; an unknown tier has no price", () => {
  expect(["standard", "default", null, undefined].map(priceTier)).toEqual(["standard", "standard", "standard", "standard"]);
  expect(priceTier("priority")).toBe("fast");
  expect(priceTier("FAST")).toBe("fast");
  expect(priceTier("ultrafast")).toBe("ultrafast");
  expect(priceTier("scale")).toBeNull();
  expect(tokenCost("gpt-6-astra", "priority", million({ input: 1e6 }))).toBe(20);
  expect(tokenCost("claude-opus-5-5", "fast", million({ input: 1e6, output: 1e6 }))).toBe(48);
  // A tier the provider does not publish for that model is unpriced, never priced as standard.
  expect(tokenCost("gpt-6-luna", "ultrafast", million({ input: 1e6 }))).toBeNull();
  expect(tokenCost("claude-sonnet-5-5", "fast", million({ input: 1e6 }))).toBeNull();
});

test("pricing cutovers use Pacific dates and indexed timelines retain all published cache rates", () => {
  const before = Date.parse("2027-03-01T07:59:00Z");
  const after = Date.parse("2027-03-01T08:01:00Z");
  expect(pricingDateAt(before)).toBe("2027-02-28");
  expect(pricingDateAt(after)).toBe("2027-03-01");
  expect(tokenRate("gpt-6.2-astra", "ultrafast", pricingDateAt(before))?.input).toBe(24);
  expect(tokenRate("gpt-6.2-astra", "ultrafast", pricingDateAt(after))?.input).toBe(48);
  expect(tokenRate("gpt-6.2-astra", "standard", "2027-02-28")?.cacheWrite).toBe(10);
  expect(tokenRate("gpt-6.1-sol", "standard", "2026-11-26")?.cacheWrite1h).toBe(5);
});

test("dated snapshot ids price as their model; unknown and synthetic models read as unpriced", () => {
  expect(tokenCost("claude-haiku-4-5-20251001", "standard", million({ input: 1e6 }))).toBe(1);
  expect(tokenCost("unknown", "standard", million({ input: 1e6 }))).toBeNull();
  expect(tokenCost("fixture-model", "standard", million({ input: 1e6 }))).toBeNull();
});

test("December API rates cover Codex releases, including both cache write durations", () => {
  const day = "2026-12-20";
  const counts = million({ input: 1e6, cacheRead: 1e6, cacheWrite: 2e6, cacheWrite1h: 1e6, output: 1e6 });
  for (const [model, input, cacheRead, output, cacheWrite, cacheWrite1h] of [
    ["gpt-6.3-astra", 8, 0.4, 40, 10, 20],
    ["gpt-6.1-terra", 1, 0.05, 5, 1.25, 2.5],
    ["gpt-6-astra", 10, 1, 50, 12.5, 25],
    ["gpt-6-sol", 2, 0.2, 10, 2.5, 5],
    ["gpt-6-luna", 0.1, 0.01, 0.5, 0.125, 0.25],
    ["gpt-5.6-sol", 5, 0.5, 30, 6.25, 12.5],
    ["gpt-5.6-terra", 2, 0.2, 12, 2.5, 5],
    ["gpt-5.6-luna", 0.2, 0.02, 1.2, 0.25, 0.5],
  ] as const) {
    expect(tokenRate(model, "default", day)).toEqual({ input, cacheRead, output, cacheWrite, cacheWrite1h });
    const usd = input + cacheRead + output + cacheWrite + cacheWrite1h;
    expect(tokenCost(model, "priority", counts, day)).toBeCloseTo(2 * usd, 9);
    if (model !== "gpt-6.3-astra") expect(tokenCost(model, "flex", counts, day)).toBeCloseTo(usd / 2, 9);
  }
  expect(tokenCost("gpt-6-astra", "ultrafast", counts, day)).toBe(591);
  expect(tokenRate("gpt-6.3-astra", "standard", "2026-12-19")).toBeNull();
  expect(tokenRate("gpt-5.6-sol", "standard", "2026-12-19")?.input).toBe(4);
  expect(tokenRate("gpt-6.3-astra-2026-12-20", "fast", day)?.input).toBe(16);
  for (const tier of ["flex", "ultrafast"]) expect(tokenCost("gpt-6.3-astra", tier, counts, day)).toBeNull();
});

test("Codex cache writes and Flex Terra have their published API equivalents; expired promotions use no rate", () => {
  const cached = million({ cacheWrite: 1e6, cacheWrite1h: 1e6 });
  expect(tokenCost("gpt-6.2-sol", "standard", cached)).toBe(5);
  expect(tokenCost("gpt-6.1-terra", "flex", million({ input: 1e6 }))).toBe(0.5);
  expect(tokenCost("gpt-6.2-sol", "ultrafast", million({ input: 1e6 }), "2027-02-28")).toBe(6);
  expect(tokenCost("gpt-6.2-sol", "ultrafast", million({ input: 1e6 }), "2027-03-01")).toBe(12);
});

test("an estimate sums priced rows and keeps unpriced counts and models apart", () => {
  const rows = [
    { model: "claude-opus-5-5", tier: "standard", counts: million({ input: 1e6 }) },
    { model: "gpt-6-luna", tier: "standard", counts: million({ output: 2e6 }) },
    { model: "mystery-model", tier: "standard", counts: million({ input: 5, output: 7 }) },
    { model: "gpt-6-luna", tier: "ultrafast", counts: million({ input: 3 }) },
    { model: "empty-model", tier: "standard", counts: million({}) },
  ];
  const estimate = estimateCost(rows);
  expect(estimate.usd).toBeCloseTo(4 + 1, 9);
  expect(estimate.unpriced).toMatchObject({ input: 8, output: 7, requests: 2 });
  expect(estimate.unpricedModels).toEqual(["gpt-6-luna", "mystery-model"]);
  const byModel = costByModel(rows);
  expect(byModel.get("claude-opus-5-5")).toBe(4);
  expect(byModel.get("gpt-6-luna")).toBeCloseTo(1, 9);
  expect(byModel.get("mystery-model")).toBeNull();
  expect(estimateCost([])).toEqual({ usd: 0, unpriced: million({ requests: 0 }), unpricedModels: [] });
});

test("per-kind costs add up to the estimate and leave a kind with no priced tokens empty", () => {
  const rows = [
    { model: "claude-opus-5-5", tier: "standard", counts: million({ input: 1e6, cacheRead: 2e6, cacheWrite: 3e6, cacheWrite1h: 1e6, output: 1e6 }) },
    { model: "gpt-6.1-sol", tier: "default", counts: million({ input: 1e6, cacheRead: 1e6, output: 1e6 }) },
    { model: "mystery-model", tier: "standard", counts: million({ input: 9e6 }) },
  ];
  const kinds = costByKind(rows);
  expect(kinds.input).toBeCloseTo(4 + 2, 9);
  expect(kinds.cacheRead).toBeCloseTo(0.4 + 0.1, 9);
  expect(kinds.cacheWrite).toBeCloseTo(2 * 5 + 8, 9);
  expect(kinds.output).toBeCloseTo(20 + 10, 9);
  const sum = Object.values(kinds).reduce<number>((total, value) => total + (value ?? 0), 0);
  expect(sum).toBeCloseTo(estimateCost(rows).usd, 9);
  expect(costByKind([{ model: "gpt-6-luna", tier: "standard", counts: million({ output: 1e6 }) }])).toMatchObject({ input: null, cacheRead: null, cacheWrite: null });
});

test("models the providers publish are priced, retired Claude and older OpenAI rows included", () => {
  // Opus 4.5 $5/$25; Opus 4.1 and Opus 4 $15/$75; GPT-5.5 $5 input, $0.50 cached, $30 output.
  expect(tokenCost("claude-opus-4-5-20251101", "standard", million({ input: 1e6, output: 1e6 }))).toBe(30);
  expect(tokenCost("claude-opus-4-1-20250805", "standard", million({ input: 1e6, cacheRead: 1e6, output: 1e6 }))).toBeCloseTo(15 + 1.5 + 75, 9);
  expect(tokenCost("claude-opus-4", "standard", million({ input: 1e6 }))).toBe(15);
  expect(tokenCost("claude-sonnet-4-20250514", "standard", million({ input: 1e6, output: 1e6 }))).toBe(18);
  expect(tokenCost("claude-3-5-haiku-20241022", "standard", million({ input: 1e6, output: 1e6 }))).toBeCloseTo(4.8, 9);
  expect(tokenCost("gpt-5.5", "standard", million({ input: 1e6, cacheRead: 1e6, output: 1e6 }))).toBeCloseTo(5 + 0.5 + 30, 9);
  expect(tokenCost("gpt-5.5", "priority", million({ output: 1e6 }))).toBe(75);
  expect(tokenCost("gpt-5.4-nano", "priority", million({ input: 1e6 }))).toBeNull();
  expect(tokenCost("gpt-5-mini", "flex", million({ input: 1e6 }))).toBe(0.125);
  expect(tokenCost("gpt-5.3-codex", "flex", million({ input: 1e6 }))).toBeNull();
});

for (const [model, input, cached, output] of [["gpt-6.2-sol", 2, 0.1, 10], ["gpt-6.2-astra", 8, 0.4, 40]] as const) {
  test(`${model} uses its published standard, Fast and promotional Ultrafast rates`, () => {
    for (const [tier, multiplier] of [["standard", 1], ["priority", 2], ["ultrafast", 3]] as const) {
      const rate = tokenRate(model, tier)!;
      expect(rate.input).toBeCloseTo(input * multiplier);
      expect(rate.cacheRead).toBeCloseTo(cached * multiplier);
      expect(rate.output).toBeCloseTo(output * multiplier);
      expect(tokenCost(model, tier, million({ input: 1e6, cacheRead: 1e6, output: 1e6 }))).toBeCloseTo((input + cached + output) * multiplier);
    }
    expect(tokenRate(model, "flex")).toBeNull();
    expect(tokenRate(model, "unknown")).toBeNull();
  });
}

/* A new catalogue model arrives with its price: add its published rate to
   usageEstimates.json, or name it under `unpriced` there with the reason. */
test("every model a launch picker offers has a price or a stated reason for none", () => {
  const day = estimates.version.slice(0, 10);
  const unpriced = new Set(estimates.unpriced.map((row) => row.model));
  const priced = (id: string) => tokenRate(id, "standard", day) !== null;
  const engines = Object.keys(ENGINE_MODELS) as Array<keyof typeof ENGINE_MODELS>;
  const missing = engines.flatMap((engine) =>
    [...new Set([...launchModelIds(engine), ...ENGINE_MODELS[engine].map((option) => option.id)])]
      .filter((id) => !priced(id) && !unpriced.has(id))
      .map((id) => `${engine}: ${id}`));
  expect(missing).toEqual([]);
  // A model that has a rate leaves the unpriced list.
  expect([...unpriced].filter(priced)).toEqual([]);
});

test("Opus 5.6 and Sonnet 5.6 carry their published rates, and Fast only where one is published", () => {
  const day = "2026-12-22";
  expect(tokenRate("claude-opus-5-6", "standard", day)).toEqual({ input: 4, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8, output: 20 });
  expect(tokenRate("claude-opus-5-6", "fast", day)).toEqual({ input: 8, cacheRead: 0.4, cacheWrite: 10, cacheWrite1h: 16, output: 40 });
  expect(tokenRate("claude-sonnet-5-6", "standard", day)).toEqual({ input: 2, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4, output: 10 });
  expect(tokenRate("claude-sonnet-5-6", "fast", day)).toBeNull();
});

test("Copilot's dotted Claude spelling prices as the same release, never a neighbouring one", () => {
  const day = "2026-12-22";
  expect(tokenRate("claude-haiku-4.5", "standard", day)).toEqual(tokenRate("claude-haiku-4-5", "standard", day)!);
  expect(tokenRate("claude-haiku-4.9", "standard", day)).toBeNull();
});

test("Gemini rates follow their published cutovers", () => {
  const rate = (model: string, day: string) => tokenRate(model, "standard", day);
  expect(rate("gemini-3.8-flash", "2026-12-31")).toEqual({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, cacheWrite1h: 0.75, output: 3.75 });
  expect(rate("gemini-3.8-flash", "2027-01-01")).toEqual({ input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, cacheWrite1h: 1.5, output: 7.5 });
  // Gemini 4 cache writes cost ordinary input until January 12, 2027, then 1.25 times it.
  for (const [model, input, cacheRead, output] of [["gemini-4-neon", 3, 0.15, 15], ["gemini-4-hydrogen", 1.5, 0.075, 7.5], ["gemini-4-argon", 4, 0.2, 20]] as const) {
    expect(rate(model, "2027-01-11")).toEqual({ input, cacheRead, output, cacheWrite: input, cacheWrite1h: input });
    expect(rate(model, "2027-01-12")).toEqual({ input, cacheRead, output, cacheWrite: input * 1.25, cacheWrite1h: input * 1.25 });
  }
});
