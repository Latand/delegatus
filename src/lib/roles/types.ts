export const ROLE_IDS = [
  "orchestrator",
  "legatus",
  "reviewer",
  "verifier",
  "builder",
  "architect",
  "cleaner",
  "prod-auditor",
  "deployer",
  "merger",
  "maintainer",
  "curator",
  "issue-reporter",
  "visual-critic",
] as const;

export type RoleId = typeof ROLE_IDS[number];

export type RoleEngine = "claude" | "codex" | "antigravity";

export type RoleConfig = {
  agentMemoryMaxBytes?: number | null;
  engine: RoleEngine;
  model: string;
  effort: string;
  serviceTier?: string;
};

type RoleParameterBase = {
  key: string;
  label: string;
  description: string;
  required?: boolean;
};

export type RoleParameter = RoleParameterBase & ({
  kind: "text";
  default?: string;
} | {
  kind: "integer";
  default?: number;
  min?: number;
  max?: number;
} | {
  kind: "select";
  default?: string;
  options?: readonly string[];
});

export type RoleDefinition = {
  engineLock?: RoleEngine;
  id: RoleId;
  name: string;
  description: string;
  config: RoleConfig;
  parameters: readonly RoleParameter[];
  promptScaffold: string;
  safetyFences: readonly string[];
  capabilities: readonly ("read-only" | "production-read" | "production-write" | "spawn" | "seat-tick-settings" | "seat-messages")[];
  /** Builder and reviewer only: the runtime of each parameter variant,
      shipped values merged with this install's mapping (#1876). */
  variants?: Partial<Record<RoleVariantId, RoleConfig>>;
};

/** A settings/manager snapshot identifies validated content independently from
    the on-disk file schema. */
export type RoleRegistryHealth =
  | { state: "healthy" }
  | { state: "degraded"; reason: "preset unavailable" };

/** A mapping row a retirement set back to its default, shown until the
    operator touches the row (docs/design/model-sizing-tiers.md §5). */
export type RoleMappingReset = { id: string; row: string; from: RoleConfig; at: string };

export type RoleRegistrySnapshot = {
  roles: RoleDefinition[];
  revision: string;
  health: RoleRegistryHealth;
  resets?: RoleMappingReset[];
  /** The project the roles were read for, when one was named: `roles` then carry
      its own rows over the machine's, and `projectRows` names those rows. */
  project?: string;
  projectRows?: ProjectRowNotes;
};

/** The rows a project holds itself, by mapping row key, each with its end. */
export type ProjectRowNotes = Record<string, { until: string | null }>;

/** Existing manager-table callers retain registry provenance on the list they
    already persist for delivery retries. */
export type RegistryRoleDefinitions = RoleDefinition[] & {
  registry?: Pick<RoleRegistrySnapshot, "revision" | "health" | "resets" | "projectRows">;
};

/** The parameter combinations that run on their own runtime, per role, in
    the order the mapping lists them. `trivial` is `size=trivial`, the
    small-change tier (docs/design/model-sizing-tiers.md §1); the fix rows sit
    together, a fix round's runtime following its lane's domain
    (docs/design/agent-prompt-contract.md §3 (a)). */
export const ROLE_VARIANT_IDS = {
  builder: ["trivial", "frontend", "docs", "apply-fixes", "frontend-fixes", "docs-fixes"],
  reviewer: ["trivial"],
} as const;
export type VariantRoleId = keyof typeof ROLE_VARIANT_IDS;
export type RoleVariantId = typeof ROLE_VARIANT_IDS[VariantRoleId][number];
export type BuilderVariantId = typeof ROLE_VARIANT_IDS.builder[number];
/** The two variants an older build already knew; a file carrying only these
    stays schema 2. */
export const SCHEMA_2_VARIANT_IDS: readonly string[] = ["frontend", "apply-fixes"];
/** The variants schema 3 knows; a file storing any other one is schema 4, so a
    build that predates the fix rows refuses it instead of dropping the row. */
export const SCHEMA_3_VARIANT_IDS: readonly string[] = ["trivial", "frontend", "docs", "apply-fixes"];

export type RoleOverride = {
  engineLock?: RoleEngine;
  config?: Partial<RoleConfig>;
  promptScaffold?: string;
  /** Valid on `builder` and `reviewer` only, keyed by that role's variants. */
  variants?: Partial<Record<RoleVariantId, Partial<RoleConfig>>>;
};

/** One once-per-install retirement of a stale mapping value (§5). `reset` is
    present while the operator has not touched the row since it was reset. */
export type RoleMappingRetirementRecord = {
  at: string;
  reset?: { row: string; from: RoleConfig };
};

export type RoleOverridesFile = {
  /** 1 without variants; 2 with only the variants an older build knew; 3 once
      a newer variant (builder trivial/docs, reviewer trivial) is stored, and 4
      once a fix row (builder frontend-fixes/docs-fixes) is, so an older build
      refuses unsupported rows instead of misreading them. Schema 5 carries a
      Codex service tier on a row or variant. Schema 6 carries scoped memory caps.
      Schema 7 carries optional role engine locks. */
  schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  overrides: Partial<Record<RoleId, RoleOverride>>;
  retirements?: Record<string, RoleMappingRetirementRecord>;
};

export type RoleParamValues = Record<string, string | number>;

export type ResolvedRole = {
  definition: RoleDefinition;
  config: RoleConfig;
  params: RoleParamValues;
  "prompt": string;
  requiresDeploymentConfirmation: boolean;
};
