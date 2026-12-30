import type { Pipeline } from "@/lib/pipelines/types";
import { waitForStateLock } from "@/lib/state/lockWait";

import { ActivityStore } from "./store";
import { pipelineMember } from "./tokenAttribution";
import { commitUsage } from "./tokenStore";
import { accountKey, type CloudSessionUsage } from "./tokenUsage";

/*
 * A Claude Cloud session leaves no transcript on this host, so it is counted
 * from the cumulative totals the lane reads from it
 * (docs/design/activity-token-usage.md §4 rule 11).
 */

export interface CloudStageSession {
  pipeline: Pick<Pipeline, "id" | "project" | "srcConversationId" | "taskIds">;
  stageId: string;
  role: string;
  accountId: string;
  sessionId: string;
}

/** Longest wait for a busy store: the caller is inside one bounded cloud read. */
const WAIT_MS = 5_000;

/** Counts what this reading adds to the session's figure. A store that cannot
    take it is reported and left: accounting never fails a stage. */
export async function recordCloudSessionUsage(session: CloudStageSession, usage: CloudSessionUsage, now: number): Promise<void> {
  const { pipeline, stageId, sessionId } = session;
  try {
    const member = pipelineMember(pipeline);
    await waitForStateLock("activity.cloud-usage", () => {
      const store = ActivityStore.open();
      try {
        store.transaction(() => commitUsage(store.db, {
          owner: { conversation: `claude-cloud:${sessionId}`, project: pipeline.project, engine: "claude",
            role: session.role, pipelineId: pipeline.id, stageId },
          records: usage.models.map(({ model, counts }) => ({ engine: "claude" as const, id: sessionId, at: usage.at, model, tier: null, counts, total: true })),
          attribution: () => ({ account: accountKey("claude", session.accountId), member, model: null, tier: null }),
          malformed: 0, now,
        }));
      } finally { store.close(); }
    }, { waitMs: WAIT_MS });
  } catch (error) {
    console.error(`[activity] Claude Cloud usage of pipeline ${pipeline.id} stage ${stageId} was not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}
