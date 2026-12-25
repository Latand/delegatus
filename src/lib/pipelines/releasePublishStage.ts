import type { EffectivePipelineRole, PipelineStage } from "./types";

export function isReleasePublishStage(stage: PipelineStage, role: EffectivePipelineRole = stage.effectiveRole): boolean {
  return stage.kind === "run" && stage.role?.roleId === "deployer" && role.roleId === "deployer"
    && stage.role.params?.mode === "release" && role.access === "read-write";
}
