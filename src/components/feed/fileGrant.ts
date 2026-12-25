"use client";

import { createContext, useContext, useMemo } from "react";

import type { FileGrant } from "@/components/preview/artifactResource";

/**
 * The task the files a feed or a previewed document shows are read for. A
 * workspace member reads a picture or a report outside their projects (stage
 * scratch, the temp root, an evidence folder) because a task of their
 * workspace shows it; the file routes check that claim (taskAlbum/fileGrant.ts).
 * Null where no task holds the conversation: the folder rule decides alone.
 */
export const FileGrantContext = createContext<FileGrant | null>(null);

export function useFileGrant(): FileGrant | null {
  return useContext(FileGrantContext);
}

/**
 * Whether the paths a feed shows are files of this machine. False for a cloud
 * stage's conversation (its paths name files of the provider's machine): a
 * link to one is then plain text, and no picture is asked for.
 */
export const LocalFilesContext = createContext(true);

type AssignmentLike = { path?: string | null; conversationId?: string | null };
type TaskLike = { id: string; assignments?: readonly AssignmentLike[] };
type PipelineLike = {
  taskIds?: readonly string[];
  runs?: ReadonlyArray<{ attempts?: ReadonlyArray<{ agentPath?: string | null; conversationId?: string | null }> }>;
};

/** Each conversation (by its id and by every transcript path) mapped to the
    first task that holds it: an assignment first, then a pipeline stage's
    attempt bound to the task. */
export function conversationTaskIndex(tasks: readonly TaskLike[], pipelines: readonly PipelineLike[]): Map<string, string> {
  const index = new Map<string, string>();
  const add = (key: string | null | undefined, taskId: string) => {
    if (key && !index.has(key)) index.set(key, taskId);
  };
  for (const task of tasks) {
    for (const assignment of task.assignments ?? []) {
      add(assignment.conversationId, task.id);
      add(assignment.path, task.id);
    }
  }
  for (const pipeline of pipelines) {
    const taskId = pipeline.taskIds?.[0];
    if (!taskId) continue;
    for (const run of pipeline.runs ?? []) {
      for (const attempt of run.attempts ?? []) {
        add(attempt.conversationId, taskId);
        add(attempt.agentPath, taskId);
      }
    }
  }
  return index;
}

export function conversationTaskId(index: ReadonlyMap<string, string>, file: { path?: string | null; conversationId?: string | null } | null | undefined): string | null {
  if (!file) return null;
  return (file.conversationId ? index.get(file.conversationId) : undefined) ?? (file.path ? index.get(file.path) : undefined) ?? null;
}

const EMPTY: ReadonlyMap<string, string> = new Map();

/** Which task holds each conversation, read where the board's tasks live. */
export const ConversationTaskContext = createContext<ReadonlyMap<string, string>>(EMPTY);

/** The index, kept by identity while its content is unchanged, so a board
    poll that changed nothing it maps re-renders no feed. */
export function useConversationTaskIndex(tasks: readonly TaskLike[], pipelines: readonly PipelineLike[]): ReadonlyMap<string, string> {
  const built = useMemo(() => conversationTaskIndex(tasks, pipelines), [tasks, pipelines]);
  const signature = useMemo(() => JSON.stringify([...built]), [built]);
  /* eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on content */
  return useMemo(() => built, [signature]);
}

/** The grant a conversation's feed reads its files under. */
export function useConversationFileGrant(file: { path?: string | null; conversationId?: string | null } | null | undefined): FileGrant | null {
  const taskId = conversationTaskId(useContext(ConversationTaskContext), file);
  return useMemo(() => (taskId ? { taskId } : null), [taskId]);
}
