import { buildKanbanModel, cardHasLiveWork } from "@/components/kanban/kanbanModel";
import { withoutArchivedPredecessors } from "@/lib/accounts/identity";
import { buildBranchGroups, OVERVIEW, projectKey } from "@/components/projectModel";
import { buildSchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands } from "@/components/scheme/taskBands";
import { projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";
import type { SeatRefs } from "@/lib/tasks/groupHide";
import type { TaskStatus } from "@/lib/tasks/types";
import type { FilesResponse } from "@/lib/types";
import { compactPipelineArtifactPaths, compactPipelineLayoutFlows, pipelinesForProjects } from "../pipelines/pipelineModel";
import { collapseContext, finishedLaneOutcomePaths, pipelineCursorStagePaths, shouldCollapseWorker } from "../scheme/workerCollapse";
import { isPlacedTask } from "../scheme/taskGeometry";
import { overviewAttention } from "./overviewPhone";
import { buildMobileBoard } from "./mobileBoardModel";
import { attentionKey, buildPhoneKanban } from "./phoneKanbanModel";

/** The first links while the tab downloads its board. Use the same bands,
    retention, hiding, pins and order as the columns. Per-tab changes and
    saved layout preferences apply when the dashboard takes over. */
export function firstPhoneCards(board: Pick<FilesResponse, "files" | "tasks" | "pipelines" | "flows" | "archivedProjects" | "projectDisplayNames">, project: string, status: TaskStatus, seat: SeatRefs | null, now: number) {
  const overview = project === OVERVIEW;
  const includes = (row: { project: string }) => overview ? !board.archivedProjects?.includes(row.project) : row.project === project;
  const tasks = board.tasks.filter(includes);
  // The dashboard scopes conversations to the project and keeps all lanes
  // for workflow membership, including their links across projects.
  const { pipelines, flows } = board;
  const files = withoutArchivedPredecessors(board.files).filter(file => includes({ project: projectKey(file) }));
  const projects = overview ? new Set([...files.map(projectKey), ...tasks.map(task => task.project), ...pipelines.filter(includes).map(lane => lane.project)]) : new Set([project]);
  const surface = pipelinesForProjects(pipelines, projects, files);
  const compact = compactPipelineArtifactPaths(pipelines, flows, files);
  const collapse = collapseContext({ files, flows, pipelines, pinnedPaths: new Set(),
    protectedPaths: pipelineCursorStagePaths(pipelines, files), outcomePaths: finishedLaneOutcomePaths(pipelines, flows, files) });
  const byProject = new Map<string, typeof files>();
  for (const file of files) {
    if (compact.has(file.path) || shouldCollapseWorker(file, collapse)) continue;
    const key = projectKey(file);
    const rows = byProject.get(key);
    if (rows) rows.push(file);
    else byProject.set(key, [file]);
  }
  const groups = [...byProject].flatMap(([key, rows]) => buildBranchGroups(rows, key, { now }));
  const layout = buildSchemeLayout(groups, [], files, compactPipelineLayoutFlows(pipelines, flows), [], pipelines, surface, undefined, undefined, tasks.filter(isPlacedTask), undefined, { now });
  const projection = projectTaskWorkflows(tasks, pipelines, flows, files, overview ? undefined : project);
  const bands = buildTaskBands(layout, { tasks, projection, deferDoneVisibility: true, untitled: "" });
  const model = buildKanbanModel({ bands, tasks, pipelines, projection, files, flows, seat, now, cardFilter: overview ? cardHasLiveWork : undefined });
  const attention = overview ? overviewAttention(files, pipelines, now, [])
    : buildMobileBoard({ files, pipelines: surface, project, now }).needsYou
      .map(item => item.kind === "conversation" ? attentionKey.conversation(item.path) : attentionKey.pipeline(item.id));
  const column = buildPhoneKanban({ model, attention, now }).columns[status];
  const cards = [];
  for (const { key, card, kind } of [...column.pinned, ...column.cards, ...column.unlinked].slice(0, 12)) {
    const target = card.task ? ["task", card.task.id]
      : kind === "pipeline" ? ["pipeline", card.pipelines[0]?.pipeline.id]
      : ["c", card.members[0]?.file.conversationId];
    if (!target[1] || !card.title || card.titlePending) break;
    cards.push({ key, title: card.title.slice(0, 600), color: card.color, href: `#${target[0]}=${encodeURIComponent(target[1])}`,
      progress: card.task?.progress?.value, projectName: overview ? board.projectDisplayNames?.[card.project] : undefined });
  }
  return { project, status, cards };
}

export type FirstPhoneCards = ReturnType<typeof firstPhoneCards>;
