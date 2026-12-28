import { crew, duration, groupTracks, queueLine, titleOf, type Group } from "@/components/kanban/trackModel";
import { buildKanbanModel, cardHasLiveWork, KANBAN_STATUSES } from "@/components/kanban/kanbanModel";
import { withoutArchivedPredecessors } from "@/lib/accounts/identity";
import { buildBranchGroups, OVERVIEW, projectKey } from "@/components/projectModel";
import { buildSchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands } from "@/components/scheme/taskBands";
import { projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";
import type { SeatRefs } from "@/lib/tasks/groupHide";
import type { TaskStatus } from "@/lib/tasks/types";
import { translate, type Locale, type TFunction } from "@/lib/i18n";
import type { FilesResponse } from "@/lib/types";
import { compactPipelineArtifactPaths, compactPipelineLayoutFlows, pipelinesForProjects } from "../pipelines/pipelineModel";
import { collapseContext, finishedLaneOutcomePaths, pipelineCursorStagePaths, shouldCollapseWorker } from "../scheme/workerCollapse";
import { isPlacedTask } from "../scheme/taskGeometry";
import { firstPhoneCardRows } from "./firstPhoneCardRows";
import { overviewAttention } from "./overviewPhone";
import { buildMobileBoard } from "./mobileBoardModel";
import { attentionKey, buildPhoneKanban } from "./phoneKanbanModel";

/** The first links while the tab downloads its board. Use the same bands,
    retention, hiding, pins and order as the columns. Per-tab changes and
    saved layout preferences apply when the dashboard takes over. Each card
    carries the rows of the full card that replaces it. */
export function firstPhoneCards(board: Pick<FilesResponse, "files" | "tasks" | "pipelines" | "flows" | "archivedProjects" | "projectDisplayNames"> & Partial<Pick<FilesResponse, "workLinks">>, project: string, status: TaskStatus, seat: SeatRefs | null, now: number, locale: Locale, workspaceProjects?: readonly string[]) {
  const t: TFunction = (key, params) => translate(locale, key, params);
  const overview = project === OVERVIEW;
  const scope = workspaceProjects && new Set(workspaceProjects);
  const includes = (row: { project: string }) => overview ? (!scope || scope.has(row.project)) && !board.archivedProjects?.includes(row.project) : row.project === project;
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
  const phone = buildPhoneKanban({ model, attention });
  const column = phone.columns[status];
  const cards = [];
  const firstUnlinked = column.unlinked[0]?.key;
  for (const row of [...column.pinned, ...column.cards, ...column.unlinked].slice(0, 12)) {
    const { key, card, kind } = row;
    const item = row.resolve();
    const target = kind === "task" ? ["task", card.task?.id]
      : kind === "pipeline" && item.card.pipelines[0] ? ["pipeline", item.card.pipelines[0].pipeline.id]
      : ["c", item.firstAgent?.conversationId];
    if (!target[1] || !card.title || card.titlePending) break;
    const { title, ...rows } = firstPhoneCardRows(t, locale, item, now, board.workLinks);
    cards.push({ key, href: `#${target[0]}=${encodeURIComponent(target[1])}`, title: title.slice(0, 600), ...rows,
      color: card.color, projectName: overview ? board.projectDisplayNames?.[card.project] : undefined,
      heading: key === firstUnlinked ? t("kanban.notOnTask", { count: column.unlinked.length }) : undefined });
  }
  if (overview || !tasks.some(task => task.board !== "hidden")) return { project, status, cards };
  // Only layout and readable link text cross this boundary. In particular
  // a track needs neither the agent record nor a transcript path.
  const byGroup = groupTracks(KANBAN_STATUSES.flatMap(key => model.columns[key].shown).concat(model.unlinkedShown), new Date(now * 1000).setHours(0, 0, 0, 0));
  const rows = new Map(Object.values(phone.columns).flatMap(c => [...c.pinned, ...c.cards, ...c.unlinked]).map(row => [row.key, row]));
  let left = 48;
  const tracks = (["asks", "stands", "work", "waits", "new", "done"] as const).map((group: Exclude<Group, "later">) => ({
    group, count: byGroup[group].length,
    rows: byGroup[group].slice(0, left).map(card => {
      left--;
      const row = rows.get(card.id);
      const target = card.task ? ["task", card.task.id] : row?.kind === "pipeline" ? ["pipeline", card.pipelines[0]?.pipeline.id] : ["c", row?.resolve().firstAgent?.conversationId];
      const { line, since } = queueLine(t, card, group);
      const agents = group === "work" ? crew(t, card, now * 1000) : [];
      const paused = agents.filter(a => a.idle).length;
      const doing = agents.length > 1 ? t("tracks.agents", { count: agents.length - paused }) + (paused ? ", " + t("tracks.held", { count: paused }) : "") : agents[0]?.doing;
      return { key: card.id, title: titleOf(card).slice(0, 600), color: card.color, doing,
        line: line?.slice(0, 600), age: duration(t, since, now * 1000),
        href: target[1] && !card.titlePending ? `#${target[0]}=${encodeURIComponent(target[1])}` : undefined };
    }),
  }));
  return { project, status, cards, tracks };
}

export type FirstPhoneCards = ReturnType<typeof firstPhoneCards>;
