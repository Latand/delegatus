import { configForParams, listRoles, roleFenceBlock, roleScaffoldBody, validateRoleParams } from "@/lib/roles/registry";
import { OPERATOR_CORRECTION_RULE, ORCHESTRATOR_WITHOUT_MANDATE_RULES } from "@/lib/roles/defaults";
import { MAX_SCAFFOLD_LENGTH } from "@/lib/roles/store";
import { codexLaunchTier } from "@/lib/accounts/codexServiceTiers";
import { effortScale } from "@/lib/agent/efforts";
import { validateLaunchModel } from "@/lib/agent/models";
import { equivalentConfig } from "@/lib/roles/equivalents";
import type { RoleEngine } from "@/lib/roles/types";
import { isReadOnlyLockedRole, roleEngineRefusal } from "@/lib/roles/locks";
import { defaultRoleParameterValue } from "@/lib/roles/parameters";

import { PIPELINE_DISALLOWED_ROLE_IDS, type EffectivePipelineRole, type PipelineRoleId, type PipelineStage, type PipelineStageKind } from "./types";

export const PIPELINE_ROLE_IDS: readonly PipelineRoleId[] = [
  "orchestrator",
  "reviewer",
  "verifier",
  "builder",
  "architect",
  "cleaner",
  "prod-auditor",
  "deployer",
  "merger",
  "visual-critic",
];

export type PipelineRoleDefaults = {
  engine: RoleEngine;
  engineLock?: RoleEngine;
  model: string | null;
  effort: string | null;
  serviceTier?: string;
  access?: "read-only" | "read-write";
  promptScaffold?: string | null;
  /** The supplied text parameter values push the scaffold past the stage cap,
      which the role's defaults fit: the text parameters to shorten and by
      how many characters in total. Resolution refuses such a stage, because
      the cut would drop the end of the role's rules. */
  parameterOverflow?: { keys: string[]; characters: number };
};

/** Adapter seam for #35. The role registry can register its resolver at startup.
    Optional operator-chosen parameter values override registry defaults when the
    role's prompt scaffold is substituted. */
export type PipelineRoleLookup = (roleId: string, params?: Record<string, string | number>, project?: string) => PipelineRoleDefaults | null;

let installedLookup: PipelineRoleLookup | null = null;

/** Production adapter for the shared issue-35 registry. */
export const pipelineRoleLookup: PipelineRoleLookup = (roleId, params, project = "") => {
  const definition = listRoles(project).find((candidate) => candidate.id === roleId);
  if (!definition) return null;
  const parameters = Object.fromEntries(
    definition.parameters.map((parameter) => {
      /* Operator overrides win over registry defaults, but only for a known,
         non-empty value; a blank field keeps the default, so the scaffold token
         stays intact. */
      const chosen = params?.[parameter.key];
      const value = chosen !== undefined && chosen !== "" ? chosen : defaultRoleParameterValue(parameter);
      return [parameter.key, value];
    }),
  );
  /* Reuse the canonical renderer so a Builder domain=frontend stage gets the
     same frontend guidance resolveRole emits — a hand-rolled substitution here
     dropped it, weakening the Opus scaffold. Fences stay separate so a near-limit
     body can be trimmed to the store cap without ever cutting a fence. */
  /* A pipeline stage never carries the seat mandate, so an orchestrator stage
     reads the working rules and the worker rule after its scaffold. */
  const render = (values: typeof parameters, visualSelfCheck = true) => definition.id === "orchestrator"
    ? `${roleScaffoldBody(definition, values, project, true)}\n\n${ORCHESTRATOR_WITHOUT_MANDATE_RULES}`
    : roleScaffoldBody(definition, values, project, false, visualSelfCheck);
  const fences = roleFenceBlock(definition);
  const budget = MAX_SCAFFOLD_LENGTH - fences.length;
  const supplied = definition.parameters.filter((parameter) => parameter.kind === "text" && parameters[parameter.key] !== defaultRoleParameterValue(parameter));
  const withDefaults = supplied.length
    ? { ...parameters, ...Object.fromEntries(supplied.map((parameter) => [parameter.key, defaultRoleParameterValue(parameter)])) }
    : parameters;
  /* The builder's visual self-check repeats what the visual critic judges.
     It yields to a stored override that fills the cap without it, so an
     override that fit before the check existed still stores whole; supplied
     text never displaces it, because that overflow is refused below. */
  const visualSelfCheck = definition.id !== "builder" || render(withDefaults).length <= budget;
  const body = render(parameters, visualSelfCheck);
  /* The trim stays for an operator override stored near the cap. A cut that
     only the supplied text values cause is reported instead, so the stage is
     refused before its scaffold is stored without the end of its rules. */
  const trimmedBody = body.slice(0, budget);
  // Stored overrides can fill the cap before the shared working rules begin.
  const storedBody = trimmedBody.includes(OPERATOR_CORRECTION_RULE)
    ? trimmedBody : `${OPERATOR_CORRECTION_RULE}\n\n${body}`.slice(0, budget);
  const parameterOverflow = body.length > budget && supplied.length > 0
    && render(withDefaults, visualSelfCheck).length <= budget
    ? { keys: supplied.map((parameter) => parameter.key), characters: body.length - budget }
    : undefined;
  return {
    /* Parameter-aware runtime: Builder domain=frontend → its frontend row, a
       fix round (mode=apply-fixes) → the fix row its domain and size select,
       matching the registry so an omitted override does not silently fall
       back to the base config. */
    ...configForParams(definition, parameters),
    ...(definition.engineLock ? { engineLock: definition.engineLock } : {}),
    access: definition.capabilities.includes("read-only") ? "read-only" : "read-write",
    promptScaffold: `${storedBody}${fences}`,
    ...(parameterOverflow ? { parameterOverflow } : {}),
  };
};

export function setPipelineRoleLookup(lookup: PipelineRoleLookup | null): void {
  installedLookup = lookup;
}

/**
 * Canonical value-validation for a pipeline stage's role params, so a create
 * POST cannot freeze a scaffold with a bogus select option, an out-of-range
 * integer, an unknown key, or over-long text — the same rules the shared role
 * registry enforces. `requireRequired` is off: a pipeline stage resolves absent
 * params to registry defaults (a reviewer needs no explicit diffSource — it
 * reviews the stage's own branch), matching how role-less stages already work.
 * Returns an error string for the caller to surface as a 400, or null when ok.
 */
export function validatePipelineRoleParams(roleId: string, params: Record<string, string | number> | undefined): string | null {
  if (!params) return null;
  const definition = listRoles().find((candidate) => candidate.id === roleId);
  if (!definition) return null; // an unknown roleId is already rejected upstream
  const result = validateRoleParams(definition, params, { requireRequired: false });
  return result.ok ? null : result.error;
}

export function resolvePipelineRole(
  stage: Pick<PipelineStage, "role" | "engine" | "model" | "effort" | "serviceTier" | "preferredServiceTier" | "access">,
  kind: PipelineStageKind,
  lookup?: PipelineRoleLookup | null,
  project = "",
): { role?: EffectivePipelineRole; error?: string; field?: "model" | "serviceTier" | "preferredServiceTier" } {
  const ref = stage.role;
  if (ref !== undefined && (!ref || typeof ref !== "object" || Array.isArray(ref))) {
    return { error: "stage role must be an object" };
  }
  const rawRoleId = ref && typeof ref.roleId === "string" ? ref.roleId.trim() : "";
  if (ref && !rawRoleId) return { error: "stage roleId is required when role is present" };
  if (rawRoleId && !PIPELINE_ROLE_IDS.includes(rawRoleId as PipelineRoleId)) return { error: `unknown pipeline role: ${rawRoleId}` };
  if (rawRoleId && PIPELINE_DISALLOWED_ROLE_IDS.includes(rawRoleId as PipelineRoleId)
    && !(rawRoleId === "deployer" && ref?.params?.mode === "release" && kind === "run")) {
    return { error: `role ${rawRoleId} is not allowed in a pipeline (it requires interactive deploy confirmation)` };
  }
  const roleParams = ref && ref.params && typeof ref.params === "object" && !Array.isArray(ref.params) ? ref.params : undefined;
  if (stage.engine !== undefined && stage.engine !== "claude" && stage.engine !== "codex" && stage.engine !== "antigravity") {
    return { error: "stage engine must be claude, codex or antigravity" };
  }
  if (stage.access !== undefined && stage.access !== "read-only" && stage.access !== "read-write") {
    return { error: "stage has an invalid access value" };
  }
  if (kind === "review-loop" && stage.access === "read-write") {
    return { error: "review-loop stages require read-only access" };
  }
  if (isReadOnlyLockedRole(rawRoleId) && stage.access === "read-write") {
    return { error: `role ${rawRoleId} is read-only; a stage cannot give it read-write access` };
  }
  const registry = lookup === undefined ? installedLookup : lookup;
  const builder = registry?.("builder", undefined, project) ?? null;
  if (!builder) return { error: "Builder role is unavailable in the role registry" };
  const roleId = rawRoleId ? rawRoleId as PipelineRoleId : null;
  const registered = roleId ? registry?.(roleId, roleParams, project) ?? null : null;
  if (registered?.parameterOverflow) {
    const { keys, characters } = registered.parameterOverflow;
    return { error: `role ${roleId} parameter ${keys.join(", ")} makes its scaffold ${characters} characters longer than the ${MAX_SCAFFOLD_LENGTH} a stage stores, which would cut the end of its rules; shorten ${keys.length === 1 ? "it" : "them"} by at least ${characters} characters` };
  }
  const value = (override: unknown, fallback: string | null | undefined): string | null => {
    if (override === null) return null;
    if (typeof override === "string") return override.trim() || null;
    return fallback ?? null;
  };
  const engine = stage.engine ?? registered?.engine ?? builder.engine;
  const engineRefusal = roleEngineRefusal(roleId, engine, registered?.engineLock);
  if (engineRefusal) return { error: engineRefusal };
  if (stage.preferredServiceTier !== undefined && engine !== "codex") {
    return { error: "preferredServiceTier is Codex only", field: "preferredServiceTier" };
  }
  const target = roleId === "visual-critic" && registered?.model && registered.effort
    ? equivalentConfig({ engine: registered.engine, model: registered.model, effort: registered.effort }, engine)
    : registered;
  const model = value(stage.model, target?.model ?? builder.model);
  const effort = value(stage.effort, target?.effort ?? builder.effort);
  const row = registered ?? builder;
  const tier = codexLaunchTier({ engine, model, fast: undefined, serviceTier: stage.serviceTier,
    roleDefault: stage.preferredServiceTier ?? row.serviceTier,
    roleDefaultApplies: stage.preferredServiceTier !== undefined || (engine === row.engine && model === row.model) });
  if ("error" in tier) return { error: tier.error, field: "serviceTier" };
  if (model) {
    const validation = validateLaunchModel(engine, model);
    if ("error" in validation) return { error: validation.error, field: "model" };
  }
  const scale = effortScale(engine, model)!;
  if (effort && !scale.includes(effort)) {
    return { error: `stage effort for ${engine}/${model ?? "default"} must be one of: ${scale.join(", ")}` };
  }
  /* The store refuses to load a referenced role without a scaffold, so an
     empty resolution must fail the create instead of persisting a record
     that can never load back. */
  const promptScaffold = roleId && typeof registered?.promptScaffold === "string"
    ? registered.promptScaffold.trim() || null
    : null;
  if (roleId && !promptScaffold) {
    return { error: `role ${roleId} resolves to an empty prompt scaffold` };
  }
  return {
    role: {
      roleId,
      engine,
      model,
      effort,
      ...(tier.tier ? { serviceTier: tier.tier, serviceTierSource: tier.required ? "explicit" as const : "role-default" as const } : {}),
      ...(stage.preferredServiceTier ? { preferredServiceTier: stage.preferredServiceTier } : {}),
      access: kind === "review-loop" || isReadOnlyLockedRole(roleId) ? "read-only" : stage.access ?? registered?.access ?? builder.access ?? "read-write",
      promptScaffold,
    },
  };
}

/**
 * Whether a stage's resolved runtime was set by hand rather than taken from its
 * role's row (docs/design/model-sizing-tiers.md §2, R3): the engine or model
 * differs from what the install's mapping gives this role and these params.
 * Judged on the resolved values: a converted fix stage runs its fix row and
 * reads as not explicit, and a fix stage stored before that change, which
 * copied its implementer's runtime, reads the same as its implementer.
 */
export function stageRuntimeIsExplicit(
  stage: Pick<PipelineStage, "role" | "effectiveRole">,
  lookup?: PipelineRoleLookup | null,
  project = "",
): boolean {
  const registry = lookup === undefined ? installedLookup : lookup;
  const roleId = stage.effectiveRole.roleId ?? "builder";
  const row = registry?.(roleId, stage.effectiveRole.roleId ? stage.role?.params : undefined, project) ?? null;
  if (!row) return true;
  return row.engine !== stage.effectiveRole.engine || (row.model ?? null) !== (stage.effectiveRole.model ?? null);
}
