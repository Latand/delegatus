import { acceptsEffort, clampEffortToScale, effortWithoutMode } from "@/lib/agent/efforts";
import { variantForParams } from "@/lib/roles/paramConfig";

import { cloudStageConfigurationError, isCloudRuntime } from "./cloudStage";
import { resolvePipelineRole, type PipelineRoleLookup } from "./roles";
import { isEffectiveRole } from "./storedRecord";
import type { EffectivePipelineRole, Pipeline, PipelineStage } from "./types";

/*
 * Who chose a stage's engine, model and effort. The stage's own `engine`,
 * `model` and `effort` are present only when its creator, or an accepted
 * override, named them; a value that is absent there came from the role table,
 * and `effectiveRole` holds what the table said when the stage was written.
 * Records written before this reading existed carry the same distinction.
 *
 * A stage that starts takes the table's value of that moment for everything
 * nobody named (`takeTableRuntime`), so an order written into the table reaches
 * every stage that starts after it.
 */

export type NamedStageRuntime = { engine: boolean; model: boolean; effort: boolean };

type RuntimeFields = Pick<PipelineStage, "engine" | "model" | "effort" | "runtime" | "account" | "serviceTier" | "tableDefaults">;

/** Values the record states although nobody named them. An older release's
    override names all three fields and leaves this mark behind; its choice wins. */
function markedDefaults(stage: RuntimeFields): readonly string[] {
  return stage.engine === undefined && Array.isArray(stage.tableDefaults) ? stage.tableDefaults : [];
}

/** Which of the three were named. A named model, account, service tier or
    cloud runtime belongs to one engine, so it holds the engine too. */
export function namedStageRuntime(stage: RuntimeFields): NamedStageRuntime {
  const defaults = markedDefaults(stage);
  const model = stage.model !== undefined && !defaults.includes("model");
  return {
    engine: stage.engine !== undefined || (model && stage.model !== null) || !!stage.account?.trim() || stage.serviceTier != null
      || (isCloudRuntime(stage.runtime) && !defaults.includes("runtime")),
    model,
    effort: stage.effort !== undefined,
  };
}

/** The table row a stage reads, as a mapping row key: `builder:frontend`. */
export function stageRowKey(stage: Pick<PipelineStage, "role" | "effectiveRole">): string {
  const roleId = stage.effectiveRole.roleId ?? "builder";
  const variant = stage.effectiveRole.roleId ? variantForParams(roleId, stage.role?.params) : null;
  return variant ? `${roleId}:${variant}` : roleId;
}

/**
 * Give a stage that is about to start the table's present value for every field
 * nobody named, in place. Answers whether anything changed. Access and prompt
 * text stay as the plan stored them. A combination this release cannot run
 * leaves the stage as it was.
 */
export function takeTableRuntime(stage: PipelineStage, lookup: PipelineRoleLookup | null | undefined, project: string): boolean {
  const named = namedStageRuntime(stage);
  if (named.engine && named.model && named.effort) return false;
  const current = stage.effectiveRole;
  const row = lookup?.(current.roleId ?? "builder", current.roleId ? stage.role?.params : undefined, project) ?? null;
  if (!row) return false;
  const engine = named.engine ? current.engine : row.engine;
  const model = named.model || engine !== row.engine ? current.model : row.model;
  const wanted = named.effort ? current.effort : row.effort;
  /* An effort the model does not have becomes the nearest one it has. */
  const effort = wanted && !acceptsEffort(engine, model, wanted) ? clampEffortToScale(engine, model, wanted) : wanted;
  const preferredServiceTier = engine === "codex" ? stage.preferredServiceTier : undefined;
  const resolved = resolvePipelineRole({ role: stage.role, engine, model, effort, serviceTier: stage.serviceTier, preferredServiceTier, access: stage.access },
    stage.kind, lookup, project).role;
  if (!resolved) return false;
  const role = { ...current, engine: resolved.engine, model: resolved.model, effort: resolved.effort };
  delete role.serviceTier; delete role.serviceTierSource; delete role.preferredServiceTier;
  if (resolved.serviceTier) Object.assign(role, { serviceTier: resolved.serviceTier, serviceTierSource: resolved.serviceTierSource });
  if (resolved.preferredServiceTier) role.preferredServiceTier = resolved.preferredServiceTier;
  if (!isEffectiveRole(role) || sameRole(role, current)) return false;

  const next: PipelineStage = { ...stage, effectiveRole: role };
  if (stage.effort != null) next.effort = role.effort;
  if (preferredServiceTier === undefined) delete next.preferredServiceTier;
  if (isCloudRuntime(stage.runtime)) {
    next.model = role.model;
    if (cloudStageConfigurationError(next)) {
      /* The project's cloud default applies to a stage it can host, exactly as at creation. */
      if (!markedDefaults(stage).includes("runtime")) return false;
      delete next.runtime;
      delete next.tableDefaults;
      if (named.model) next.model = stage.model; else delete next.model;
    }
  }
  for (const key of ["effort", "model", "runtime", "preferredServiceTier", "tableDefaults"] as const) if (!Object.hasOwn(next, key)) delete stage[key];
  Object.assign(stage, next);
  return true;
}

/**
 * The role table as an edit of a stage with unfinished work reads it: that
 * work's own runtime stands in the row's place, prompt text and access stay the
 * row's, and so does its service tier while it names the work's engine and model. An engine the edit or the stage names itself, other than the work's,
 * reads the table.
 */
export function tableForBoundWork(lookup: PipelineRoleLookup | null | undefined, work: EffectivePipelineRole, namedEngine: string | undefined): PipelineRoleLookup | null | undefined {
  if (!lookup || (namedEngine !== undefined && namedEngine !== work.engine)) return lookup;
  return (...args) => {
    const row = lookup(...args);
    return row && { ...row, engine: work.engine, model: work.model, effort: work.effort,
      serviceTier: row.engine === work.engine && row.model === work.model ? row.serviceTier
        : work.serviceTierSource === "role-default" ? work.serviceTier : undefined };
  };
}

/** The role table as an edit of a stage that keeps its engine reads it: a row of
    another engine gives way to the stage's own runtime, as in `takeTableRuntime`. */
export function tableForHeldEngine(lookup: PipelineRoleLookup | null | undefined, held: EffectivePipelineRole): PipelineRoleLookup | null | undefined {
  if (!lookup) return lookup;
  return (...args) => {
    const row = lookup(...args);
    return row && row.engine !== held.engine ? { ...row, engine: held.engine, model: held.model, effort: effortWithoutMode(held.effort), serviceTier: undefined } : row;
  };
}

function sameRole(left: PipelineStage["effectiveRole"], right: PipelineStage["effectiveRole"]): boolean {
  return (["engine", "model", "effort", "serviceTier", "preferredServiceTier"] as const).every((key) => (left[key] ?? null) === (right[key] ?? null));
}

export type StageNamingRuntime = {
  pipelineId: string;
  stageId: string;
  project: string;
  row: string;
  engine: string;
  model: string | null;
  effort: string | null;
  /** The fields its creator named that keep it off the row. */
  named: ("engine" | "model" | "effort")[];
};

/** The stages that have not started, read one of the changed rows, and will
    still run something else because their creator named it. */
export function plannedStagesNamingAnotherRuntime(
  pipelines: readonly Pipeline[],
  rows: ReadonlySet<string>,
  runtimeFor: (project: string, row: string) => { engine: string; model: string | null; effort: string | null } | null,
): StageNamingRuntime[] {
  return pipelines.flatMap((pipeline) => {
    if (pipeline.state === "completed" || pipeline.state === "closed" || pipeline.hiddenAt) return [];
    return pipeline.stages.flatMap((stage): StageNamingRuntime[] => {
      if (!stage.effectiveRole) return [];
      const row = stageRowKey(stage);
      const attempts = pipeline.runs?.find((run) => run.stageId === stage.id)?.attempts ?? [];
      if (!rows.has(row) || attempts.some((attempt) => !attempt.historical && (attempt.startedAt || attempt.definition))) return [];
      const wanted = runtimeFor(pipeline.project, row);
      if (!wanted) return [];
      const names = namedStageRuntime(stage);
      const { engine, model, effort } = stage.effectiveRole;
      const named = [
        ...(names.engine && engine !== wanted.engine ? ["engine" as const] : []),
        ...(names.model && model !== wanted.model ? ["model" as const] : []),
        ...(names.effort && effort !== wanted.effort ? ["effort" as const] : []),
      ];
      return named.length ? [{ pipelineId: pipeline.id, stageId: stage.id, project: pipeline.project, row, engine, model, effort, named }] : [];
    });
  });
}
