"use client";

import { useMemo } from "react";

import type { ReviewGroup as Flow } from "@/components/flows/reviewGroup";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import { conversationFrameRole, seatRole, type FrameRole } from "@/lib/roleFrames";
import type { BoardTask } from "@/lib/tasks/types";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

import { attentionEntryProject, needsYouHolds, type MobileAttentionEntry } from "../attention/attentionQueue";
import { needsYouEntrySince, stageRole } from "../attention/needsYouPanel";
import { createKanbanModel, KANBAN_STATUSES, type KanbanCard, type KanbanModel } from "../kanban/kanbanModel";
import { textField } from "../kanban/taskText";
import { useBands } from "../kanban/useBands";
import { useSeatConversations } from "../orchestrator/useOrchestratorSeat";
import { createOverviewGroups } from "../overviewGroups";
import { pipelinesForProjects } from "../pipelines/pipelineModel";
import { OVERVIEW, projectKey } from "../projectModel";
import type { WorkspaceScope } from "../team/workspaceFilter";
import { isWorkingAgent, workingClock } from "../workingAgents";
import { workingSince } from "../workingSince";
import { fleetOf, type Fleet, type FleetStop, type StateTone } from "./fleet";
import { cardInProgress, stageStartsNext, type StopHolder } from "./workState";

export interface OverviewAgent {
  role: FrameRole;
  engine: string;
  model: string | null;
  /** Unix seconds its turn started. */
  since: number | null;
  /** The copy of the repository it works in, when that is a worktree. */
  worktree: string | null;
}

/** Where a press on a card or a stop leads. */
export type OverviewTarget =
  /** The one list of forms, in Legatus. */
  | { kind: "forms" }
  | { kind: "task"; project: string; id: string }
  | { kind: "lane"; project: string; id: string }
  | { kind: "conversation"; project: string; file: FileEntry }
  | { kind: "seat"; project: string };

/** One card of the Overview: a form, live work, or a stop. Live work is quiet between two agents: its lane runs and nobody works on it now. */
export interface OverviewWork {
  id: string;
  project: string;
  name: string;
  title: string;
  tone: StateTone;
  /** Unix seconds: since when it waits, works or stands. */
  since: number | null;
  /** Who works on it; on quiet work, whose stage it stands at. */
  role: FrameRole;
  /** The agents behind it, the newest first; live work alone counts them. */
  agents: readonly OverviewAgent[];
  /** On quiet work: the stage's agent has not begun yet. */
  startsNext?: boolean;
  /** Whose move a stop is. */
  holder?: StopHolder;
  /** What the search reads, in lower case. */
  words: string;
  target: OverviewTarget;
}

export interface OverviewWorkInput {
  /** The projects on show: neither archived nor outside the chosen workspace. */
  projects: readonly string[];
  /** The chosen workspace, or null for every project. */
  scope: WorkspaceScope | null;
  displayName: (project: string) => string;
  files: FileEntry[];
  tasks: readonly BoardTask[];
  flows: Flow[];
  pipelines: Pipeline[];
  fleet: Fleet;
  waits: readonly MobileAttentionEntry[];
  /** Unix seconds: the clock the fleet was read at. */
  now: number;
}

export interface OverviewBoardWork {
  asks: OverviewWork[];
  live: OverviewWork[];
  stops: OverviewWork[];
  /** Agents working in the projects on show, by the fleet's count. */
  working: number;
  /** Tasks the board draws. */
  drawn: ReadonlySet<string>;
}

const NO_FILES: FileEntry[] = [];
const NO_DRAFTS: string[] = [];

const newest = (a: { since: number | null; id: string }, b: { since: number | null; id: string }) => (b.since ?? 0) - (a.since ?? 0) || a.id.localeCompare(b.id);
const lower = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n").normalize("NFC").toLocaleLowerCase();

function cardsOf(model: KanbanModel): KanbanCard[] {
  return [...KANBAN_STATUSES.flatMap((status) => model.columns[status].cards), ...model.unlinked, ...model.hiddenGroups];
}

function agentOf(file: FileEntry, role: FrameRole): OverviewAgent {
  const since = workingSince(file);
  return { role, engine: file.engine, model: file.model ?? null, since: since === null ? null : since / 1000, worktree: file.worktree ?? null };
}

/** Live work: every card of the project boards that moves now, and every working agent no card holds (a project's orchestrator among them). */
function liveWork(t: TFunction, model: KanbanModel, input: OverviewWorkInput, seats: ReadonlySet<string>): OverviewWork[] {
  const { displayName, projects, files, now: clock } = input;
  const shown = new Set(projects);
  const drawn = new Set<string>();
  const live: OverviewWork[] = [];
  const seen = new Set<string>();
  for (const card of cardsOf(model)) {
    if (seen.has(card.id) || !shown.has(card.project) || !cardInProgress(card, clock)) continue;
    seen.add(card.id);
    const members = card.members.filter((member) => member.working);
    for (const member of members) drawn.add(member.file.path);
    const agents = members.map((member) => agentOf(member.file, conversationFrameRole({ stage: stageRole(member.stage?.stage ?? null), file: member.file })))
      .sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
    const lane = card.pipelines[0]?.pipeline ?? null;
    const between = agents.length ? null : card.pipelines.map(({ pipeline }) => pipeline).find((pipeline) => pipeline.cursor) ?? lane;
    const stage = between?.stages.find(({ id }) => id === between.cursor?.stageId) ?? null;
    const title = card.titlePending ? t("kanban.untitled") : card.title;
    const name = displayName(card.project);
    live.push({
      id: card.id, project: card.project, name, title, tone: agents.length ? "live" : "quiet",
      since: agents[0]?.since ?? (card.workingSinceMs ? card.workingSinceMs / 1000 : null),
      role: agents[0]?.role ?? conversationFrameRole({ stage: stageRole(stage) }),
      agents,
      startsNext: Boolean(stage && between && stageStartsNext(between)),
      words: lower(name, title, card.searchText),
      target: card.task ? { kind: "task", project: card.project, id: card.task.id }
        : lane ? { kind: "lane", project: card.project, id: lane.id }
          : members[0] ? { kind: "conversation", project: card.project, file: members[0].file } : { kind: "seat", project: card.project },
    });
  }
  for (const file of files) {
    const project = projectKey(file);
    if (drawn.has(file.path) || !shown.has(project) || !isWorkingAgent(file, clock)) continue;
    const seat = Boolean(file.seat) || seats.has(file.path) || Boolean(file.conversationId && seats.has(file.conversationId));
    const agent = agentOf(file, conversationFrameRole({ seat, file, project }));
    const name = displayName(project);
    const title = seat ? t("overview.seatRuns") : cleanTitle(file.title) || t("search.untitled");
    live.push({
      id: `conversation:${file.path}`, project, name, title, tone: "live", since: agent.since, role: agent.role, agents: [agent],
      words: lower(name, title, seat ? file.title : null),
      target: seat ? { kind: "seat", project } : { kind: "conversation", project, file },
    });
  }
  return live.sort(newest);
}

function askedWork(entry: MobileAttentionEntry, input: OverviewWorkInput, byConversation: ReadonlyMap<string, FileEntry>): OverviewWork | null {
  if (entry.kind !== "prototype" && entry.kind !== "secret-request") return null;
  const project = attentionEntryProject(entry);
  const source = entry.kind === "prototype" ? entry.notice.source : undefined;
  const file = source?.conversationId ? byConversation.get(source.conversationId) : undefined;
  const stage = source?.pipelineId ? input.pipelines.find(({ id }) => id === source.pipelineId)?.stages.find(({ id }) => id === source.stageId) ?? null : null;
  const known = stage || file ? conversationFrameRole({ stage: stageRole(stage), file, project }) : "neutral";
  const role = known === "neutral" ? seatRole(project) : known;
  const title = entry.kind === "prototype" ? entry.notice.roundTitle?.trim() || entry.notice.title : entry.notice.target;
  const name = input.displayName(project);
  return {
    id: entry.id, project, name, title, tone: "form", since: needsYouEntrySince(entry), role,
    agents: file ? [agentOf(file, role)] : [],
    words: lower(name, title, entry.kind === "prototype" ? entry.notice.title : null),
    target: { kind: "forms" },
  };
}

function stoppedWork(t: TFunction, stop: FleetStop, input: OverviewWorkInput, titles: ReadonlyMap<string, string>): OverviewWork {
  const { lane, file, project } = stop;
  const task = lane?.taskIds?.[0];
  const title = (lane ? (task && titles.get(task)) || cleanTitle(textField(lane.task, "title")) : cleanTitle(file?.title ?? "")) || t("search.untitled");
  const stage = lane?.stages.find(({ id }) => id === lane.cursor?.stageId) ?? null;
  const name = input.displayName(project);
  return {
    id: stop.id, project, name, title, tone: "stopped", since: stop.since, holder: stop.holder,
    role: conversationFrameRole({ stage: stageRole(stage), file }),
    agents: file ? [agentOf(file, conversationFrameRole({ file }))] : [],
    words: lower(name, title),
    target: lane ? task && titles.has(task) ? { kind: "task", project, id: task } : { kind: "lane", project, id: lane.id } : { kind: "conversation", project, file: file! },
  };
}

/**
 * What the Overview draws (docs/design/navigation-rewrite/README.md). The live
 * cards are the project boards' own cards over every project at once
 * (`useBands`, `createKanbanModel`), so a task, its title and its agents are
 * the ones its project shows; the forms and the stops are the fleet's.
 */
export function useOverviewWork(input: OverviewWorkInput): OverviewBoardWork {
  const { t } = useLocale();
  const { projects, scope, files, tasks, flows, pipelines, fleet, waits, displayName } = input;
  const now = workingClock(input.now);
  const seatRefs = useSeatConversations(true);
  const shown = useMemo(() => new Set(projects), [projects]);
  const groupProjects = useMemo(() => createOverviewGroups(), []);
  const groups = useMemo(() => groupProjects(files, projects, now), [groupProjects, files, projects, now]);
  const surfacePipelines = useMemo(() => pipelinesForProjects(pipelines, shown, files), [pipelines, shown, files]);
  const boardTasks = useMemo(() => tasks.filter((task) => shown.has(task.project)), [tasks, shown]);
  const everywhere = useMemo(() => ({}), []);
  const { bands, projection } = useBands({ project: OVERVIEW, overview: everywhere, groups, manual: NO_FILES, files, flows, pipelines, surfacePipelines, tasks: boardTasks, allTasks: boardTasks, drafts: NO_DRAFTS, now });
  const buildModel = useMemo(() => createKanbanModel(), []);
  const model = useMemo(() => buildModel({ bands, tasks: boardTasks, pipelines, projection, files, flows, seat: seatRefs, now }), [buildModel, bands, boardTasks, pipelines, projection, files, flows, seatRefs, now]);
  const seats = useMemo(() => new Set([...(seatRefs?.conversationIds ?? []), ...(seatRefs?.paths ?? [])]), [seatRefs]);

  const read = useMemo<OverviewWorkInput>(() => ({ projects, scope, files, tasks, flows, pipelines, fleet, waits, displayName, now }),
    [projects, scope, files, tasks, flows, pipelines, fleet, waits, displayName, now]);
  const live = useMemo(() => liveWork(t, model, read, seats), [t, model, read, seats]);
  const byConversation = useMemo(() => new Map(files.flatMap((file) => (file.conversationId ? [[file.conversationId, file] as const] : []))), [files]);
  const titles = useMemo(() => new Map(tasks.map((task) => [task.id, textField(task.text, "title")] as const)), [tasks]);
  /* With no workspace chosen the column holds every open form, those of an archived project and of Legatus too: the number beside Legatus counts them. */
  const asks = useMemo(() => read.waits.filter((entry) => needsYouHolds(entry) && (!read.scope || read.scope.has(attentionEntryProject(entry))))
    .flatMap((entry) => askedWork(entry, read, byConversation) ?? []).sort(newest), [read, byConversation]);
  const stops = useMemo(() => read.fleet.stops.filter(({ project }) => shown.has(project)).map((stop) => stoppedWork(t, stop, read, titles)), [t, read, shown, titles]);
  const drawn = useMemo(() => new Set([...live, ...stops].flatMap(({ target }) => (target.kind === "task" ? [target.id] : []))), [live, stops]);
  const working = useMemo(() => projects.reduce((sum, project) => sum + fleetOf(fleet, project).working, 0), [projects, fleet]);
  return { asks, live, stops, working, drawn };
}
