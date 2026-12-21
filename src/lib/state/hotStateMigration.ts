import { statePath } from "@/lib/configDir";
import { planFlowStateMigration } from "@/lib/flows/store";
import { planPipelineStateMigration } from "@/lib/pipelines/store";
import { hasRetainedPipelineState } from "@/lib/state/sqliteStateStore";
import { planWorkflowStateMigration } from "@/lib/workflows/store";

export interface HotStateMigrationPlan {
  flows: { records: number; keys: string[] };
  pipelines: { records: number; keys: string[] };
  pipelinesArchive: { records: number; keys: string[] };
  workflows: { records: number; keys: string[] };
}

type CollectionMigrationPlan = { records: number; keys: string[] };

function validateMigrationPlan(collection: string, plan: CollectionMigrationPlan): CollectionMigrationPlan {
  const seen = new Set<string>();
  for (const key of plan.keys) {
    if (!key || seen.has(key)) throw new Error(`duplicate or empty ${collection} migration key: ${key}`);
    seen.add(key);
  }
  return plan;
}

/** A retained pair already owns its rows. Startup initializes missing peers
 * independently and upgrades the pair in place under the writer fence. */
export function hotStateMigrationApplied(): boolean {
  return hasRetainedPipelineState(statePath("state.sqlite"));
}

/** Parse and normalize every legacy source without opening the SQLite database. */
export function hotStateMigrationDryRun(): HotStateMigrationPlan {
  const pipelines = planPipelineStateMigration();
  return {
    flows: validateMigrationPlan("flows", planFlowStateMigration()),
    pipelines: validateMigrationPlan("pipelines", pipelines.pipelines),
    pipelinesArchive: validateMigrationPlan("pipelines_archive", pipelines.archive),
    workflows: validateMigrationPlan("workflows", planWorkflowStateMigration()),
  };
}
