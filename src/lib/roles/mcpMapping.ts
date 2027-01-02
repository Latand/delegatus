import { codexServiceTierRefusal, tierOffers } from "@/lib/accounts/codexServiceTiers";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { persistentRefusal } from "@/lib/accounts/codexPersistent";
import { allowedAccountIdsForProject } from "@/lib/accounts/projectBindings";
import { effortScale, modelHasPersistent, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { launchModelIds } from "@/lib/agent/models";

import { ROLE_VARIANT_DEFAULTS } from "./paramConfig";
import { ROLE_DEFAULTS } from "./defaults";
import type { RoleMappingPatch } from "./store";
import type { RoleConfig, RoleId, RoleRegistrySnapshot } from "./types";

/* What an agent may write into the role mapping over MCP (#2019). The store
   accepts any `gpt-*` id and any Claude family; a caller that cannot see the
   picker needs the launch catalogue itself, and a refusal that names it. */

const MAPPING_ENGINES = ["claude", "codex", "antigravity"] as const;
type MappingEngine = typeof MAPPING_ENGINES[number];

/** Every model a role row may run on, with the efforts each accepts. */
export function roleLaunchChoices(): Record<MappingEngine, Record<string, readonly string[]>> {
  const choices = { claude: {}, codex: {}, antigravity: {} } as Record<MappingEngine, Record<string, readonly string[]>>;
  for (const engine of MAPPING_ENGINES) {
    for (const model of launchModelIds(engine)) choices[engine][model] = effortScale(engine, model) ?? [];
  }
  return choices;
}

/** Why a row may not hold persistent mode in this scope: no account its launches could
    use has it. The machine's own rows ask every account, a project's the accounts it allows. */
export function roleModeRefusal(config: Pick<RoleConfig, "engine" | "model" | "effort">, project: string | null = null): string | null {
  if (config.effort !== PERSISTENT_EFFORT) return null;
  const allowed = project ? allowedAccountIdsForProject(project, "codex") : null;
  return persistentRefusal(listCodexAccounts().filter((account) => allowed === null || allowed.includes(account.id)), config.engine, config.model, config.effort);
}

/** The models of an engine that offer a mode beside their effort levels, in this scope. */
export function roleLaunchModes(project: string | null = null): Record<string, readonly string[]> {
  return Object.fromEntries(launchModelIds("codex").filter((model) => modelHasPersistent("codex", model)
    && roleModeRefusal({ engine: "codex", model, effort: PERSISTENT_EFFORT }, project) === null).map((model) => [model, [PERSISTENT_EFFORT]]));
}

export type RoleMappingViolation = { field: string; message: string; expected: string };

function configViolations(field: string, config: RoleConfig, project: string | null): RoleMappingViolation[] {
  if (config.serviceTier) {
    const accounts = listCodexAccounts();
    const offers = tierOffers(accounts, config.model, config.serviceTier);
    if (config.engine !== "codex" || !offers.offering.length) return [{ field: `${field}.serviceTier`, message: codexServiceTierRefusal(accounts, config.model, config.serviceTier), expected: "Codex model/account catalog tier id" }];
  }
  const engines: readonly string[] = MAPPING_ENGINES;
  if (!engines.includes(config.engine)) {
    return [{ field: `${field}.engine`, message: `unknown engine ${JSON.stringify(config.engine)}`, expected: `one of: ${MAPPING_ENGINES.join(", ")}` }];
  }
  const models = launchModelIds(config.engine);
  if (!models.includes(config.model)) {
    return [{
      field: `${field}.model`,
      message: `unknown ${config.engine} model ${JSON.stringify(config.model)}`,
      expected: `one of: ${models.join(", ")}`,
    }];
  }
  const scale = effortScale(config.engine, config.model) ?? [];
  if (config.effort === PERSISTENT_EFFORT) {
    const refusal = roleModeRefusal(config, project);
    return refusal ? [{ field: `${field}.effort`, message: refusal, expected: `one of: ${scale.join(", ")}` }] : [];
  }
  if (!scale.includes(config.effort)) {
    return [{
      field: `${field}.effort`,
      message: `effort ${JSON.stringify(config.effort)} is not valid for ${config.engine}/${config.model}`,
      expected: `one of: ${scale.join(", ")}`,
    }];
  }
  return [];
}

/** Every row of a patch that names a runtime outside the launch catalogue,
    collected together so one refusal lists all of them and nothing is written. */
export function roleMappingViolations(patch: Partial<Record<RoleId, RoleMappingPatch>>, project: string | null = null): RoleMappingViolation[] {
  const violations: RoleMappingViolation[] = [];
  for (const [id, change] of Object.entries(patch) as [RoleId, RoleMappingPatch][]) {
    if (change.config) violations.push(...configViolations(`overrides.${id}.config`, change.config, project));
    for (const [key, variant] of Object.entries(change.variants ?? {})) {
      if (variant) violations.push(...configViolations(`overrides.${id}.variants.${key}`, variant, project));
    }
  }
  return violations;
}

/** The registry as an agent reads it: each role's runtime and variants, with
    the revision and health. `detail` adds each role's shipped values beside them
    and whether its prompt text is overridden, for a caller that compares or
    resets; the default answer stays inside the MCP answer budget without them. */
export function roleRegistryAnswer(snapshot: RoleRegistrySnapshot, options: { detail?: boolean } = {}): Record<string, unknown> {
  return {
    ...(snapshot.project ? { project: snapshot.project, projectRows: snapshot.projectRows ?? {} } : {}),
    revision: snapshot.revision,
    health: snapshot.health,
    roles: snapshot.roles.map((role) => {
      const base = { id: role.id, name: role.name, config: role.config, ...(role.variants ? { variants: role.variants } : {}) };
      if (!options.detail) return base;
      const shipped = ROLE_DEFAULTS.find((candidate) => candidate.id === role.id)!;
      const shippedVariants = role.id in ROLE_VARIANT_DEFAULTS ? ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] : undefined;
      return {
        ...base,
        shipped: { config: shipped.config, ...(shippedVariants ? { variants: shippedVariants } : {}) },
        promptScaffoldOverridden: role.promptScaffold !== shipped.promptScaffold,
      };
    }),
    resets: snapshot.resets ?? [],
  };
}

export { roleMappingRow } from "./store";

/* The audit log lives with the store, which appends to it for every writer
   (./audit.ts); the MCP surface names the same pieces from here. */
export {
  appendRoleMappingAudit,
  changedMappingRows,
  roleMappingAuditFile,
  type RoleMappingAuditEntry,
  type RoleMappingAuditRow,
} from "./audit";
