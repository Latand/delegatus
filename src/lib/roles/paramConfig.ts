import { effortAfterPersistent, effortScale, effortWithoutMode, PERSISTENT_EFFORT } from "@/lib/agent/efforts";

import type { RoleConfig, RoleId, RoleParamValues, RoleVariantId } from "./types";

/**
 * Shipped variant configs for the parameter combinations that run on their own
 * runtime. They override the role's base config, and the install's agent
 * mapping (#1876) overrides them per variant through `variants` in
 * role-presets.json. Client-safe (no node:* imports) so the draft pane, the
 * role table and the launch line share `variantForParams` with the registry.
 */
/* Sonnet 5.5 runs the well-scoped rows, pinned by id (the `sonnet` alias moves
   with the next Sonnet): docs/design/model-sizing-tiers.md §7. */
export const BUILDER_TRIVIAL_CONFIG: RoleConfig = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
export const BUILDER_FRONTEND_CONFIG: RoleConfig = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
export const BUILDER_DOCS_CONFIG: RoleConfig = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
/* docs/design/agent-prompt-contract.md §3 (a): a fix round runs a light model
   by its lane's domain, and its brief is a list of findings, each with a place. */
export const BUILDER_APPLY_FIXES_CONFIG: RoleConfig = { engine: "codex", model: "gpt-6-luna", effort: "high" };
export const BUILDER_FRONTEND_FIXES_CONFIG: RoleConfig = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
export const BUILDER_DOCS_FIXES_CONFIG: RoleConfig = { engine: "claude", model: "claude-sonnet-5-5", effort: "high" };
/* Luna is the Codex reviewer of the light
   class, and a Claude install's row is Sonnet 5.5 (equivalents.ts). */
export const REVIEWER_TRIVIAL_CONFIG: RoleConfig = { engine: "codex", model: "gpt-6-luna", effort: "high" };

/** Shipped runtime of every variant, per role. */
export const ROLE_VARIANT_DEFAULTS = {
  builder: {
    trivial: BUILDER_TRIVIAL_CONFIG,
    frontend: BUILDER_FRONTEND_CONFIG,
    docs: BUILDER_DOCS_CONFIG,
    "apply-fixes": BUILDER_APPLY_FIXES_CONFIG,
    "frontend-fixes": BUILDER_FRONTEND_FIXES_CONFIG,
    "docs-fixes": BUILDER_DOCS_FIXES_CONFIG,
  },
  reviewer: { trivial: REVIEWER_TRIVIAL_CONFIG },
} as const satisfies Record<string, Partial<Record<RoleVariantId, RoleConfig>>>;

/**
 * The variant these parameters select, or null for the role's base row. The
 * one statement of the precedence (trivial > frontend-fixes > docs-fixes >
 * frontend > docs > apply-fixes): `trivial` wins over everything so a trivial
 * lane's fix round runs the same light row as its build; a fix round in a
 * frontend or docs lane runs that domain's fix row, so the domain rows stay the
 * implementer's; and a general fix round runs the general fix row.
 */
export function variantForParams(roleId: RoleId | string | null | undefined, params: RoleParamValues | undefined): RoleVariantId | null {
  const values = params ?? {};
  if (roleId === "reviewer") return values.size === "trivial" ? "trivial" : null;
  if (roleId !== "builder") return null;
  if (values.size === "trivial") return "trivial";
  const fixRound = values.mode === "apply-fixes";
  if (fixRound && values.domain === "frontend") return "frontend-fixes";
  if (fixRound && values.domain === "docs") return "docs-fixes";
  if (values.domain === "frontend") return "frontend";
  if (values.domain === "docs") return "docs";
  if (values.mode === "apply-fixes") return "apply-fixes";
  return null;
}

/** The shipped runtime of `variant` on `roleId`, or null when the role has no such variant. */
export function shippedVariantConfig(roleId: RoleId | string, variant: RoleVariantId): RoleConfig | null {
  const table = (ROLE_VARIANT_DEFAULTS as Partial<Record<string, Partial<Record<RoleVariantId, RoleConfig>>>>)[roleId];
  return table?.[variant] ?? null;
}

const ordinaryEffort = (config: RoleConfig): RoleConfig => config.effort === effortWithoutMode(config.effort) ? config : { ...config, effort: effortWithoutMode(config.effort) };

/** A stored row as the role tables and the maintainer picker show it. They offer no persistent mode, because a launch
    that names no effort replaces it; a row that holds it shows the ordinary effort such a launch takes. */
export function shownRow(config: RoleConfig): RoleConfig {
  return config.effort === PERSISTENT_EFFORT ? { ...config, effort: effortAfterPersistent(effortScale(config.engine, config.model)!) } : config;
}

/** The runtime a role definition runs on for these parameters: the selected
    variant's row (the install's mapping over its shipped value), else the base.
    A row holds persistent mode as the operator's preference for the role. It is
    nobody's choice for one piece of work, so work that names no effort takes an
    ordinary one; a launch, a stage or the composer names the mode itself. */
export function configForVariant(definition: { id: RoleId; config: RoleConfig; variants?: Partial<Record<RoleVariantId, RoleConfig>> }, params: RoleParamValues | undefined): RoleConfig {
  const variant = variantForParams(definition.id, params);
  if (!variant) return ordinaryEffort(definition.config);
  const config = definition.variants?.[variant] ?? shippedVariantConfig(definition.id, variant) ?? definition.config;
  return { ...ordinaryEffort(config), ...(config.agentMemoryMaxBytes == null && definition.config.agentMemoryMaxBytes != null
    ? { agentMemoryMaxBytes: definition.config.agentMemoryMaxBytes } : {}) };
}

/**
 * One launch's runtime as the launch answers state it (§3):
 * `builder·trivial claude/sonnet/high`, `(explicit)` when the caller set the
 * engine or model itself. A role-less launch is its runtime alone.
 */
export function launchRuntimeLabel(input: {
  roleId: string | null;
  variant: RoleVariantId | null;
  engine: string;
  model: string | null;
  effort: string | null;
  explicit: boolean;
  serviceTier?: string | null;
  serviceTierSource?: "explicit" | "role-default";
  preferredServiceTier?: string | null;
}): string {
  const role = input.roleId ? `${input.roleId}${input.variant ? `·${input.variant}` : ""} ` : "";
  const tier = input.serviceTier ? `/${input.serviceTier}${input.serviceTierSource === "role-default" ? " (role default, if offered)" : ""}`
    : input.preferredServiceTier ? `/default (role default ${input.preferredServiceTier} not offered by an available account)` : "";
  return `${role}${input.engine}/${input.model ?? "default"}/${input.effort ?? "default"}${tier}${input.explicit ? " (explicit)" : ""}`;
}

/** The parameters that select each variant, as a caller names them. */
export const VARIANT_PARAMS: Record<RoleVariantId, RoleParamValues> = {
  trivial: { size: "trivial" },
  frontend: { domain: "frontend" },
  docs: { domain: "docs" },
  "apply-fixes": { mode: "apply-fixes" },
  "frontend-fixes": { domain: "frontend", mode: "apply-fixes" },
  "docs-fixes": { domain: "docs", mode: "apply-fixes" },
};

/** `size=trivial`, `domain=frontend`: how a caller selects a variant. */
export function variantParamLabel(variant: RoleVariantId): string {
  return Object.entries(VARIANT_PARAMS[variant]).map(([key, value]) => `${key}=${value}`).join(" ");
}
