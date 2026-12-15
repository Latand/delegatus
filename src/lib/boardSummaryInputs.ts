import { deputyConversationRefsIn, readDeputyFileOrNull } from "@/lib/orchestrator/deputies";
import { allSeatConversations } from "@/lib/orchestrator/seats";
import { loadPipelinesForList, pipelineRevision } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import type { SeatRefs } from "@/lib/tasks/groupHide";

/* Server-side inputs of the board summary that read stores. Kept out of
   `boardSummary.ts`, which stays pure so tests and the browser fixtures can
   import it. */

/** Every conversation any project's seat names, with every deputy's, as the
    seat route's `scope=all` answer carries it. Null when the record cannot be
    read: the summary then keeps no task for a seat. */
export function boardSeatRefs(): SeatRefs | null {
  try {
    const all = allSeatConversations();
    if (!all) return null;
    const file = readDeputyFileOrNull();
    const deputies = file ? deputyConversationRefsIn(file.deputies, file.retired) : null;
    return deputies && (deputies.conversationIds.length || deputies.paths.length) ? { ...all, deputies } : all;
  } catch (error) {
    console.warn("[files] seat record unreadable for the board summary", error instanceof Error ? error.message : error);
    return null;
  }
}

/* The stored lane objects the list caches hand out are replaced on every
   write, so one hash per object stays valid for the object's life. */
const revisions = new WeakMap<Pipeline, string>();

/** `pipelineRevision` of a stored lane, hashed once per stored object. */
export function storedLaneRevision(pipeline: Pipeline): string {
  let revision = revisions.get(pipeline);
  if (revision === undefined) {
    revision = pipelineRevision(pipeline);
    revisions.set(pipeline, revision);
  }
  return revision;
}

/** The revision of each stored lane, read from the shared list cache: the
    record `GET /api/pipelines/:id` hashes, before any read projection (the
    projection read adds a publication line to `stateDetail`). A lane the
    cache cannot supply carries no revision, and its card never matches a
    full read, so it keeps the projected row. */
export function storedLaneRevisions(): (pipelineId: string) => string | undefined {
  let byId: Map<string, Pipeline> | null = null;
  return (pipelineId) => {
    if (!byId) {
      byId = new Map();
      try { for (const pipeline of loadPipelinesForList()) byId.set(pipeline.id, pipeline); } catch { /* no revisions */ }
    }
    const stored = byId.get(pipelineId);
    return stored ? storedLaneRevision(stored) : undefined;
  };
}
