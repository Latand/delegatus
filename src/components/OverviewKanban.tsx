"use client";

import { useCallback, useMemo } from "react";

import { useNowSeconds, BOARD_CLOCK_MS } from "@/hooks/useNowSeconds";
import { isOpaqueProjectKey, projectTitle } from "@/lib/displayNames";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { useLocale } from "@/lib/i18n";
import type { ReviewGroup as Flow } from "@/components/flows/reviewGroup";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { useSeatConversations } from "./orchestrator/useOrchestratorSeat";
import { cardHasLiveWork } from "./kanban/kanbanModel";
import { MobileKanban } from "./mobile/MobileKanban";
import { useClosingPipelines } from "./mobile/MobilePipelineScreen";
import { overviewAttention } from "./mobile/overviewPhone";
import { pipelinesForProjects } from "./pipelines/pipelineModel";
import { PhoneKanbanSkeleton } from "./skeletons";
import { OVERVIEW } from "./projectModel";
import { createOverviewGroups } from "./overviewGroups";

/**
 * The phone's Overview (#1820, #2098): the phone kanban a project draws
 * (`MobileKanban`) over every project at once, showing the cards with live
 * work (`cardHasLiveWork`), each naming its project. The desktop's Overview is
 * `navigation/Overview.tsx`.
 *
 * It reads the conversations every project's seat record names (#1841), so no
 * orchestrator seat draws a card. What needs one project to write into (the
 * seat, «+ Task», drafts, the per-project preferences) is not offered. A card
 * opens its task, its pipeline or its conversation full screen on the
 * navigation stack the Overview is the board of.
 */

/** Marks the bands as every project's (`useBands`). */
const EVERY_PROJECT = {};
const NO_FILES: FileEntry[] = [];
const NO_DRAFTS: string[] = [];

export interface OverviewKanbanProps {
  /** The projects the Overview shows, archived ones already removed. */
  projects: readonly string[];
  /** Display name per project key, for the label on each card. */
  displayNames: Readonly<Record<string, string>>;
  files: FileEntry[];
  /** Every stored task the Viewer holds; one payload, for every project. */
  tasks: readonly BoardTask[];
  flows: Flow[];
  pipelines: Pipeline[];
  loaded: boolean;
  phone: OverviewPhoneDoors;
}

export interface OverviewPhoneDoors {
  onOpenTask: (task: BoardTask) => void;
  onOpenPipeline: (pipeline: Pipeline) => void;
  onOpenConversation: (file: FileEntry) => void;
  /** How many tasks the board is not drawing, for ⋯ › Hidden tasks. */
  onHiddenCount?: (count: number) => void;
}

export function OverviewKanban({ projects, displayNames, files, tasks, flows, pipelines, loaded, phone }: OverviewKanbanProps) {
  const { t } = useLocale();
  /* The dashboard's board clock, shared by cadence: the working predicate is
     read from row states that age, so it must advance between scans. */
  const now = useNowSeconds(BOARD_CLOCK_MS);
  /* Null until the first answer, which hides nothing: the board draws the
     seats it does today until it is told which conversations they are. */
  const seatRefs = useSeatConversations(true);
  const shown = useMemo(() => new Set(projects), [projects]);
  const groupProjects = useMemo(() => createOverviewGroups(), []);
  /* Retain untouched project groups across changed catalog answers. */
  const groups = useMemo(
    () => groupProjects(files, projects, now),
    [groupProjects, projects, files, now],
  );
  /* The fence that lets a pipeline grow memberless stage rows, taken over the
     union instead of one project — asking per project would walk every
     pipeline and every file once per project. */
  const surfacePipelines = useMemo(() => pipelinesForProjects(pipelines, shown, files), [pipelines, shown, files]);
  const boardTasks = useMemo(() => tasks.filter((task) => shown.has(task.project)), [tasks, shown]);
  /* The phone's pin walks the queue the bar's ⚠ sheet lists on the Overview:
     every project's. Keyed by value, since the queue is rebuilt each render. */
  const closing = useClosingPipelines();
  const attentionSignature = useMemo(
    () => overviewAttention(files, pipelines, now, closing).join("\n"),
    [files, pipelines, now, closing],
  );
  const attention = useMemo(() => (attentionSignature ? attentionSignature.split("\n") : []), [attentionSignature]);
  /* The name the Overview shows for a project, never its raw key: the name
     map, else the one this browser last saw, else a readable key. The map
     falls back to the key itself for a project nobody named, and an opaque
     key is not a name. */
  const projectLabel = useCallback((project: string) => {
    const named = displayNames[project]?.trim();
    const live = named && named !== project && !isOpaqueProjectKey(named) ? named : undefined;
    return projectTitle(project, live, cachedProjectName(project));
  }, [displayNames]);
  /* An empty column says what the Overview's narrowing left out of it; the
     whole board empty says nothing works anywhere. */
  const emptyCopy = useCallback((status: TaskStatus, elsewhere: boolean) => ({
    title: elsewhere ? t("mobile2.overview.emptyColumn", { column: t(`kanban.status.${status}`) }) : t("overview.noneWorking"),
    body: t("overview.noneWorkingHint"),
  }), [t]);

  /* Not answered yet (#2071): the shape of the phone board. */
  if (!loaded) return <PhoneKanbanSkeleton seat={false} />;
  return (
    <MobileKanban
      displayedProjects={projects}
      project={OVERVIEW}
      overview={EVERY_PROJECT}
      cardFilter={cardHasLiveWork}
      groups={groups}
      manual={NO_FILES}
      files={files}
      flows={flows}
      pipelines={pipelines}
      surfacePipelines={surfacePipelines}
      tasks={boardTasks}
      allTasks={boardTasks}
      drafts={NO_DRAFTS}
      now={now}
      seatRefs={seatRefs}
      attention={attention}
      closing={closing}
      projectLabel={projectLabel}
      emptyCopy={emptyCopy}
      onOpenTask={phone.onOpenTask}
      onOpenPipeline={phone.onOpenPipeline}
      onOpenConversation={phone.onOpenConversation}
      onHiddenCount={phone.onHiddenCount}
    />
  );
}
