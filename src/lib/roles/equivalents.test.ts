import { expect, test } from "bun:test";

import { equivalentConfig, equivalentModel } from "./equivalents";
import type { RoleConfig } from "./types";

test("moving a role between engines picks the equivalent model and keeps or clamps the effort", () => {
  expect(equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" }, "claude")).toEqual({ engine: "claude", model: "claude-opus-5-6", effort: "xhigh" });
  expect(equivalentConfig({ engine: "codex", model: "gpt-5.6-terra", effort: "ultra" }, "claude")).toEqual({ engine: "claude", model: "claude-sonnet-5-6", effort: "max" });
  expect(equivalentConfig({ engine: "codex", model: "gpt-5.6-luna", effort: "low" }, "claude")).toEqual({ engine: "claude", model: "haiku", effort: "low" });
  expect(equivalentConfig({ engine: "claude", model: "fable", effort: "max" }, "codex")).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "max" });
  expect(equivalentConfig({ engine: "claude", model: "haiku", effort: "max" }, "codex")).toEqual({ engine: "codex", model: "gpt-6-luna", effort: "max" });
  const same = { engine: "claude" as const, model: "opus", effort: "high" };
  expect(equivalentConfig(same, "claude")).toBe(same);
});

test("an engine move keeps the row's memory cap, through an approved row target or the equivalent model", () => {
  const cap = 6 * 2 ** 30;
  expect(equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap }, "claude", { roleId: "builder" }))
    .toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
  expect(equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap }, "claude"))
    .toEqual({ engine: "claude", model: "claude-opus-5-6", effort: "high", agentMemoryMaxBytes: cap });
  expect(equivalentConfig({ engine: "claude", model: "opus", effort: "high", agentMemoryMaxBytes: cap }, "codex", { roleId: "architect" }))
    .toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap });
  /* No cap stays no cap: the moved row carries no key the store would read as a change. */
  expect("agentMemoryMaxBytes" in equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: null }, "claude", { roleId: "builder" })).toBe(false);
});

test("the GPT-6 models have Claude equivalents, and Sonnet no longer lands on a Terra the GPT-6 line lacks", () => {
  expect(equivalentModel("gpt-6-sol", "claude")).toBe("claude-opus-5-6");
  expect(equivalentModel("gpt-6.1-sol", "claude")).toBe("claude-opus-5-6");
  expect(equivalentModel("gpt-6-astra", "claude")).toBe("claude-opus-5-6");
  expect(equivalentModel("gpt-6-luna", "claude")).toBe("claude-sonnet-5-6");
  expect(equivalentModel("sonnet", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("claude-sonnet-5-5", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("claude-opus-5-5", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("claude-opus-5-6", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("claude-sonnet-5-6", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("opus", "codex")).toBe("gpt-6.1-sol");
  expect(equivalentModel("haiku", "codex")).toBe("gpt-6-luna");
});

/* The Sonnet 5.6 / Opus 5.6 table (docs/design/model-sizing-tiers.md §7): with
   Codex out, Sonnet 5.6 runs the well-scoped rows and Opus the judgment rows. */
test("with Codex out, every mapping row lands on its Sonnet 5.6 or Opus runtime", () => {
  const sonnet = (effort: string): RoleConfig => ({ engine: "claude", model: "claude-sonnet-5-6", effort });
  const opus: RoleConfig = { engine: "claude", model: "claude-opus-5-6", effort: "high" };
  const rows = [
    [{ roleId: "orchestrator" }, { engine: "codex", model: "gpt-6.1-sol", effort: "medium" }, opus],
    [{ roleId: "architect" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, opus],
    [{ roleId: "reviewer" }, { engine: "codex", model: "gpt-6.1-sol", effort: "medium" }, opus],
    [{ roleId: "reviewer", variant: "trivial" }, { engine: "codex", model: "gpt-6-luna", effort: "high" }, sonnet("medium")],
    [{ roleId: "verifier" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, sonnet("medium")],
    [{ roleId: "builder" }, { engine: "codex", model: "gpt-6-sol", effort: "high" }, sonnet("high")],
    [{ roleId: "builder", variant: "apply-fixes" }, { engine: "codex", model: "gpt-6-luna", effort: "high" }, sonnet("high")],
    [{ roleId: "builder", variant: "frontend" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, sonnet("high")],
    [{ roleId: "builder", variant: "docs" }, { engine: "codex", model: "gpt-6.1-sol", effort: "medium" }, sonnet("high")],
    [{ roleId: "builder", variant: "trivial" }, { engine: "codex", model: "gpt-6-luna", effort: "high" }, sonnet("high")],
    [{ roleId: "builder", variant: "frontend-fixes" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, sonnet("high")],
    [{ roleId: "builder", variant: "docs-fixes" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, sonnet("high")],
    [{ roleId: "cleaner" }, { engine: "codex", model: "gpt-6-luna", effort: "medium" }, sonnet("high")],
    [{ roleId: "maintainer" }, { engine: "codex", model: "gpt-6.1-sol", effort: "medium" }, { ...opus, effort: "medium" }],
    [{ roleId: "prod-auditor" }, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, opus],
    [{ roleId: "deployer" }, { engine: "codex", model: "gpt-6-sol", effort: "medium" }, opus],
    /* Model to model this would be Sonnet at medium: the visual critic judges, so it lands on Opus. */
    [{ roleId: "visual-critic" }, { engine: "codex", model: "gpt-6-luna", effort: "medium" }, opus],
  ] as const;
  for (const [row, from, to] of rows) expect({ row, config: equivalentConfig(from, "claude", row) }).toEqual({ row, config: to });
});

test("with Claude out, the orchestrator, the architect and the frontend builder land on their approved Codex runtime", () => {
  const opusHigh = { engine: "claude" as const, model: "opus", effort: "high" };
  expect(equivalentConfig(opusHigh, "codex", { roleId: "orchestrator" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" });
  expect(equivalentConfig(opusHigh, "codex", { roleId: "architect" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  expect(equivalentConfig({ ...opusHigh, effort: "xhigh" }, "codex", { roleId: "builder", variant: "frontend" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  /* A row with no approved target keeps the model-to-model mapping, the pinned Sonnet 5.5 included. */
  expect(equivalentConfig({ engine: "claude", model: "sonnet", effort: "xhigh" }, "codex", { roleId: "reviewer" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  expect(equivalentConfig({ engine: "claude", model: "claude-sonnet-5-5", effort: "medium" }, "codex", { roleId: "verifier" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" });
});

/* docs/design/model-sizing-tiers.md §6: the small-change and docs rows, and no
   row Sonnet may not run lands on it when it moves engine. */
test("the small-change and docs rows have approved targets, and no denied row lands on Sonnet", () => {
  const sonnetHigh: RoleConfig = { engine: "claude", model: "claude-sonnet-5-6", effort: "high" };
  expect(equivalentConfig({ engine: "codex", model: "gpt-6-luna", effort: "high" }, "claude", { roleId: "reviewer", variant: "trivial" })).toEqual({ ...sonnetHigh, effort: "medium" });
  expect(equivalentConfig({ engine: "claude", model: "claude-sonnet-5-5", effort: "medium" }, "codex", { roleId: "reviewer", variant: "trivial" })).toEqual({ engine: "codex", model: "gpt-6-luna", effort: "high" });
  expect(equivalentConfig({ engine: "claude", model: "claude-sonnet-5-5", effort: "high" }, "codex", { roleId: "builder", variant: "trivial" })).toEqual({ engine: "codex", model: "gpt-6-luna", effort: "high" });
  expect(equivalentConfig({ engine: "codex", model: "gpt-6-luna", effort: "high" }, "claude", { roleId: "builder", variant: "trivial" })).toEqual(sonnetHigh);
  expect(equivalentConfig({ engine: "claude", model: "claude-sonnet-5-5", effort: "high" }, "codex", { roleId: "builder", variant: "docs" })).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" });
  expect(equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }, "claude", { roleId: "builder", variant: "docs" })).toEqual(sonnetHigh);
  for (const row of [{ roleId: "orchestrator" }, { roleId: "architect" }, { roleId: "reviewer" }] as const) {
    for (const model of ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-6-astra"]) {
      expect({ row, model: equivalentConfig({ engine: "codex", model, effort: "medium" }, "claude", row).model }).toEqual({ row, model: "claude-opus-5-6" });
    }
  }
});

/* docs/design/agent-prompt-contract.md §3 (a): the two fix rows run Sonnet on
   Claude and land where Sonnet maps on Codex, GPT-6.1 Sol, in both directions. */
test("the frontend and docs fix rows have approved targets on both engines", () => {
  for (const variant of ["frontend-fixes", "docs-fixes"] as const) {
    const row = { roleId: "builder", variant } as const;
    expect(equivalentConfig({ engine: "claude", model: "claude-sonnet-5-5", effort: "high" }, "codex", row)).toEqual({ engine: "codex", model: "gpt-6.1-sol", effort: "high" });
    expect(equivalentConfig({ engine: "codex", model: "gpt-6.1-sol", effort: "high" }, "claude", row)).toEqual({ engine: "claude", model: "claude-sonnet-5-6", effort: "high" });
    expect(equivalentConfig({ engine: "codex", model: "gpt-6-sol", effort: "high" }, "claude", row)).toEqual({ engine: "claude", model: "claude-sonnet-5-6", effort: "high" });
  }
});

/* Visual judgement runs on Claude, never Codex (ROLE_ENGINE_LOCKS): a move to
   Codex leaves the visual critic's row where it is, edited runtime included. */
test("with Claude out, the visual critic stays on its Claude runtime", () => {
  const opusHigh: RoleConfig = { engine: "claude", model: "opus", effort: "high" };
  expect(equivalentConfig(opusHigh, "codex", { roleId: "visual-critic" })).toEqual(opusHigh);
  const edited: RoleConfig = { engine: "claude", model: "fable", effort: "max" };
  expect(equivalentConfig(edited, "codex", { roleId: "visual-critic" })).toEqual(edited);
  expect(equivalentConfig(opusHigh, "codex", { roleId: "architect" }).engine).toBe("codex");
});

test("GPT-6.2 Sol and Astra map to Opus without moving the reverse default", () => {
  for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) expect(equivalentModel(model, "claude")).toBe("claude-opus-5-6");
  expect(equivalentModel("opus", "codex")).toBe("gpt-6.1-sol");
});
