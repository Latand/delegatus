import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FirstPhoneCards } from "./firstPhoneCards";

/** Use the early column only as an index into a confirmed reader's saved
    board. A removed task, a move or a non-task row needs the full model. */
export function openingColumn(first: FirstPhoneCards, tasks: BoardTask[], pipelines: Pipeline[], files: FileEntry[]) {
  if (!Array.isArray(first.cards) || !first.cards.length || first.cards.length > 12) return null;
  const keys = new Set(first.cards.map(row => row?.key));
  if (keys.size !== first.cards.length) return null;
  const rows = tasks.filter(task => task.project === first.project && keys.has(`task:${task.id}`));
  if (rows.length !== keys.size || rows.some(task => task.status !== first.status || task.groupHidden)) return null;

  const ids = new Set(rows.map(task => task.id));
  if (ids.size !== keys.size) return null;
  const conversations = new Set<string>();
  const paths = new Set<string>();
  const launches = new Set<string>();
  for (const task of rows) for (const a of task.assignments) {
    if (a.conversationId) conversations.add(a.conversationId);
    if (a.path) paths.add(a.path);
    if (a.launchId) launches.add(a.launchId);
  }
  const lanes = pipelines.filter(lane => lane.taskIds?.some(id => ids.has(id))
    || (lane.creationIntent && ids.has(lane.creationIntent.taskId))
    || lane.runs.some(run => run.attempts.some(a =>
      (a.conversationId && conversations.has(a.conversationId)) || (a.agentPath && paths.has(a.agentPath)) || (a.launchId && launches.has(a.launchId)))));
  for (const lane of lanes) for (const run of lane.runs) for (const a of run.attempts) {
    if (a.conversationId) conversations.add(a.conversationId);
    if (a.agentPath) paths.add(a.agentPath);
  }
  return { tasks: rows, pipelines: lanes, files: files.filter(file => paths.has(file.path) || (file.conversationId && conversations.has(file.conversationId))) };
}
