import type { NextRequest } from "next/server";
import { agentRegistry, readOnlyConversationLookupFromSnapshot } from "@/lib/agent/registry";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { findPipelineRecord, loadPipelinesForList } from "@/lib/pipelines/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { projectForCwd } from "@/lib/scanner/describe";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { runsElsewhere } from "@/lib/links/linked";
import type { PrototypeReviewRound } from "./types";
import { PrototypeError } from "./input";

export interface PrototypeCaller { conversationId: string | null; project: string | null }
export const PROTOTYPE_RECEIPT_SCOPE_HEADER = "x-llv-prototype-receipt-scope";
/** The same identity at receipt admission, HTTP dispatch and settled replay. */
export function prototypeProjectReceiptScope(conversationId: string, taskId: string | null, project: string): string {
  return JSON.stringify(["prototype-project-v1", conversationId, canonicalProject(project), taskId]);
}

export interface PrototypeWorld {
  pipeline(id: string): import("@/lib/pipelines/types").Pipeline | null;
  caller(request: NextRequest): PrototypeCaller;
  stage(conversationId: string): { taskIds: string[]; project: string; source: PrototypeReviewRound["source"] } | null;
  orchestrator(project: string): string | null;
}
export const prototypeWorld: PrototypeWorld = {
  pipeline: id => findPipelineRecord(id),
  caller(request) {
    const id = callerConversationId(request);
    if (!id) {
      if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) throw new PrototypeError("caller could not be identified",403);
      return { conversationId: null, project: null };
    }
    const conversation = readOnlyConversationLookupFromSnapshot(agentRegistry().readOnlySnapshot()).conversation(id as `conversation_${string}`);
    const cwd = conversation?.generations.at(-1)?.launchProfile?.cwd;
    const project = conversation?.projectOwnership?.project ?? (cwd ? projectForCwd(cwd) : null);
    return { conversationId: id, project: project ? canonicalProject(project) : null };
  },
  stage(conversationId) {
    return prototypeStageForConversation(conversationId);
  },
  orchestrator(project) {
    return authorizedManagerSeats(productionManagerAuthoritySources()).find(seat =>
      seat.project && canonicalProject(seat.project) === canonicalProject(project))?.conversationId ?? null;
  },
};
export class PrototypeProjectAccessError extends PrototypeError {
  constructor() { super("prototype access is limited to the caller's project", 403); }
}
export function taskForPrototype(taskId: string, caller: PrototypeCaller, write = false) {
  const task = loadPrototypeTask(taskId);
  if (!task) throw new PrototypeError("task not found",404);
  if (caller.conversationId && (!caller.project || canonicalProject(task.project) !== canonicalProject(caller.project))) throw new PrototypeProjectAccessError();
  if (write && runsElsewhere(task)) throw new PrototypeError("this task's prototypes are owned by another installation",409);
  return task;
}

/** Shared task inference for HTTP admission and caller-bound receipt recovery. */
export function prototypeStageForConversation(conversationId: string,
  pipelines: readonly import("@/lib/pipelines/types").Pipeline[] = loadPipelinesForList()): ReturnType<PrototypeWorld["stage"]> {
  const found = pipelines.flatMap(pipeline => pipeline.runs.flatMap(run => run.attempts
    .filter(attempt => attempt.conversationId === conversationId && !attempt.historical)
    .map(attempt => ({ taskIds: pipeline.taskIds, project: pipeline.project,
      source: { conversationId, pipelineId: pipeline.id, stageId: run.stageId, attempt: attempt.n } }))));
  if (found.length > 1) throw new PrototypeError("caller holds multiple pipeline stages; publication cannot choose a task",409);
  return found[0] ?? null;
}
