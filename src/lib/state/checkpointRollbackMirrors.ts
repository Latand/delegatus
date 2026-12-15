import { readdir, lstat } from "node:fs/promises";
import path from "node:path";
import type { HotStateCheckpoint } from "./hotStateAuthority";

export const CORE_ROLLBACK_MIRRORS = {
  flows: "flows.json",
  pipelines: "pipelines.json",
  pipelines_archive: "pipelines-archive.json",
  workflows: "workflows.json",
} as const;

export type RollbackMirrorStep = keyof typeof CORE_ROLLBACK_MIRRORS | "legacy-mirrors";

export const LEGACY_MIRROR_MAX_MS = 120_000;

/** Use the previous mirrors' file sizes when available and the SQLite
 * footprint as an estimate for mirrors that are missing or have since grown.
 * Measuring metadata keeps the budget calculation off the copy path. */
export async function legacyRollbackMirrorBudget(directory: string): Promise<{ priorBytes: number; timeoutMs: number }> {
  const core = new Set<string>(Object.values(CORE_ROLLBACK_MIRRORS));
  let priorBytes = 0;
  const visit = async (relative: string): Promise<void> => {
    let entries;
    try { entries = await readdir(path.join(directory, relative), { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (child !== "backups" && !child.startsWith(`backups${path.sep}`)) await visit(child);
      } else if (entry.isFile() && /\.(json|ndjson)$/.test(entry.name) && !core.has(entry.name)) {
        try {
          const file = await lstat(path.join(directory, child));
          if (file.isFile()) priorBytes += file.size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  };
  await visit("");
  const size = async (name: string) => {
    try {
      const file = await lstat(path.join(directory, name));
      return file.isFile() ? file.size : 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };
  const databaseBytes = await Promise.all([size("state.sqlite"), size("state.sqlite-wal")]);
  const estimatedBytes = Math.max(priorBytes, databaseBytes[0] + databaseBytes[1]);
  return { priorBytes, timeoutMs: Math.min(LEGACY_MIRROR_MAX_MS, 30_000 + 1_000 * Math.ceil(estimatedBytes / (8 * 1024 ** 2))) };
}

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
