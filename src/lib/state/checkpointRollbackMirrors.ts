import type { HotStateCheckpoint } from "./hotStateAuthority";

export const CORE_ROLLBACK_MIRRORS = {
  flows: "flows.json",
  pipelines: "pipelines.json",
  pipelines_archive: "pipelines-archive.json",
  workflows: "workflows.json",
} as const;

export type RollbackMirrorStep = keyof typeof CORE_ROLLBACK_MIRRORS | "legacy-mirrors";

export async function checkpointHotStateRollbackMirrorsForDemotion(
  onStep?: (step: RollbackMirrorStep) => void,
): Promise<HotStateCheckpoint["revisions"]> {
  const [flows, pipelines, workflows] = await Promise.all([
    import("@/lib/flows/store"),
    import("@/lib/pipelines/store"),
    import("@/lib/workflows/store"),
  ]);
  onStep?.("flows");
  const flowRevision = await flows.checkpointFlowRollbackMirrorForDemotionAsync();
  onStep?.("pipelines");
  const pipelineRevisions = await pipelines.checkpointPipelineRollbackMirrorsForDemotionAsync(() => onStep?.("pipelines_archive"));
  onStep?.("workflows");
  const workflowRevision = await workflows.checkpointWorkflowRollbackMirrorForDemotionAsync();
  /* Stores moved by #1870 record their mirror in `state_imports`, not in the
     checkpoint record older adapters parse. */
  onStep?.("legacy-mirrors");
  const { checkpointLegacyCollectionMirrorsForDemotion } = await import("@/lib/state/legacyCollections");
  await checkpointLegacyCollectionMirrorsForDemotion();
  return {
    flows: flowRevision,
    pipelines: pipelineRevisions.pipelines,
    pipelinesArchive: pipelineRevisions.pipelinesArchive,
    workflows: workflowRevision,
  };
}
