import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { PhoneKanbanPlace } from "./phoneKanbanPlace";

/** Narrow the saved model to the column the phone opens. Its own ordering,
    visibility and pins still choose the first screen. Inbox also carries
    unlinked conversations, and a remembered offset needs every row above it. */
export function openingColumn(project: string, place: PhoneKanbanPlace, tasks: BoardTask[], pipelines: Pipeline[], files: FileEntry[]) {
  const { column, offsets } = place;
  if (column === "inbox" || offsets[column]) return null;
  const rows = tasks.filter(task => task.project === project && taskBoardStatus(task) === column);
  if (!rows.length || rows.length === tasks.length) return null;

  const ids = new Set(rows.map(task => task.id));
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
