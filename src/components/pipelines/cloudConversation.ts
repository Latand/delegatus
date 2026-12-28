import type { TFunction } from "@/lib/i18n";
import { cloudConversationPath, cloudEngine, cloudTurnRunning, isCloudConversationPath, type CloudAttemptRef } from "@/lib/pipelines/cloudStage";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { cloudAttemptRef, resolveStageNavFile, stageAttemptPlace, stageAttempts, stageCardLabel, type StageNavTarget } from "./pipelineModel";

/*
 * A cloud stage attempt as a conversation of the board
 * (docs/design/cloud-stage-conversation.md). Everything its header says comes
 * from the pipeline record; its steps and the time of the last one come from
 * the provider, read by the feed while the conversation is on screen.
 */

const instant = (value: string | null | undefined) => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** What the record knows of how the remote turn ended. The stage's own state is
 * no answer: the engine also fails an attempt after its turn completed (a moved
 * head, a refused diff), and stops watching a task that may still be running. */
function turnEnd(attempt: PipelineStageAttempt): "completed" | "failed" | "unknown" {
  const cloud = attempt.cloud!;
  if (cloud.observed?.state === "completed" || cloud.phase === "completed" || cloud.result || cloud.patch || cloud.save?.completed) return "completed";
  return cloud.failureConfirmed || cloud.observed?.state === "failed" ? "failed" : "unknown";
}

function conversationFile(t: TFunction, pipeline: Pipeline, stage: PipelineStage, attempt: PipelineStageAttempt, ref: CloudAttemptRef): FileEntry {
  const engine = cloudEngine(ref.runtime);
  const path = cloudConversationPath(ref.pipelineId, ref.stageId, ref.attempt);
  const running = cloudTurnRunning(pipeline, attempt);
  /* The provider saying the turn failed is what a local agent shows as stopped.
     A stage given up with the turn's end unknown is neither stopped nor done. */
  const unsettled = !running && attempt.state === "failed" && !attempt.verdict && !attempt.report;
  const end = turnEnd(attempt);
  const died = unsettled && end === "failed";
  const unresolved = unsettled && end === "unknown";
  const started = instant(attempt.startedAt), completed = instant(attempt.completedAt);
  const task = (pipeline.task ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? t("kanban.pipeline");
  const title = `${stageCardLabel(t, stage, stageAttemptPlace(pipeline, stage.id, { path }))} · ${task}`;
  return {
    path, cloudAttempt: unresolved ? { ...ref, unresolved } : ref, root: engine === "claude" ? "claude-projects" : "codex-sessions", name: title, title, project: pipeline.project,
    engine, fmt: engine, kind: "session", parent: null, size: 0, sessionStartedAt: attempt.startedAt,
    /* The age of the last step: unknown until it is read, unless the attempt has ended. */
    mtime: running ? 0 : (completed ?? 0) / 1000,
    activity: running ? "live" : "idle", proc: died ? "killed" : null, pid: null,
    model: attempt.cloud!.model ?? attempt.effectiveRole?.model ?? null, effort: attempt.effectiveRole?.effort ?? null,
    lastTurn: started === null ? null : { startedAt: started, endedAt: running || died ? null : completed ?? started },
    pendingQuestion: null, waitingInput: null,
  };
}

/** Every cloud conversation these pipelines hold, one per attempt that ran in the cloud. */
export function cloudConversationFiles(t: TFunction, pipelines: readonly Pipeline[]): FileEntry[] {
  return pipelines.flatMap((pipeline) => pipeline.stages.flatMap((stage) => stageAttempts(pipeline, stage.id).flatMap((attempt) => {
    const ref = cloudAttemptRef(pipeline, stage.id, attempt);
    return ref ? [conversationFile(t, pipeline, stage, attempt, ref)] : [];
  })));
}

/** The conversation a stage target names among the scanned files, or the cloud one the pipelines hold. */
export function stageConversationFile(t: TFunction, pipelines: readonly Pipeline[], files: readonly FileEntry[], target: StageNavTarget | null): FileEntry | null {
  if (!isCloudConversationPath(target?.agentPath)) return resolveStageNavFile(target, files);
  return cloudConversationFiles(t, pipelines).find((file) => file.path === target!.agentPath) ?? null;
}
