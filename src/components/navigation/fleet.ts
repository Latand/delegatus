import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { attentionReason } from "../attention";
import { attentionEntryProject, needsYouHolds, type MobileAttentionEntry } from "../attention/attentionQueue";
import { projectKey } from "../projectModel";
import { isWorkingAgent } from "../workingAgents";
import { workingSince } from "../workingSince";
import { laneStopNow, type StopHolder } from "./workState";

/*
 * The one count behind the sidebar and the Overview
 * (docs/design/navigation-rewrite/README.md, «One count»): how many agents
 * work in a project, how many forms wait for the operator there and how much
 * of its work has stopped. Both surfaces read this reading, so a project's
 * number is the same on its row, in its dot's popover and on the board.
 */

export interface ProjectFleet {
  /** Forms that wait for the operator's answer (`needsYouHolds`). */
  forms: number;
  /** Agents whose turn is running now (`isWorkingAgent`). */
  working: number;
  /** Tasks and conversations whose work stopped (`Fleet.stops`). */
  stopped: number;
}

/** Work that stopped: one task's lanes together, or one conversation of its own. */
export interface FleetStop {
  id: string;
  project: string;
  holder: StopHolder;
  /** Unix seconds; null when nothing says since when. */
  since: number | null;
  /** The lane that stopped, or the conversation. */
  lane?: Pipeline;
  file?: FileEntry;
}

export interface Fleet extends ProjectFleet {
  /** Everything `stopped` counts, the latest stop first. */
  stops: readonly FleetStop[];
  byProject: ReadonlyMap<string, ProjectFleet>;
  /** Forms by project, the shape the phone's sheet and the panels read. */
  formsByProject: ReadonlyMap<string, number>;
  /** Working agents by project, the shape `buildProjectSummaries` reads. */
  workingByProject: ReadonlyMap<string, number>;
  /** Unix seconds the newest running turn of each working project started; 0 when nothing says. */
  startedByProject: ReadonlyMap<string, number>;
}

/** What a project's dot says: a question waits, an agent works, the work stopped, or nothing happens. */
export type StateTone = "form" | "live" | "stopped" | "quiet";

const NOTHING: ProjectFleet = { forms: 0, working: 0, stopped: 0 };

const EMPTY: readonly never[] = [];

/** Every stop, once: lanes by the project board's own state, then the conversations that belong to none of them. */
function readStops(files: readonly FileEntry[], now: number, waits: readonly MobileAttentionEntry[], lanes: readonly Pipeline[], closing: ReadonlySet<string>): FleetStop[] {
  const stops = new Map<string, FleetStop>();
  const staged = new Set<string>();
  for (const lane of lanes) {
    const stop = closing.has(lane.id) ? null : laneStopNow(lane);
    if (!stop) continue;
    for (const run of lane.runs) for (const attempt of run.attempts) {
      if (attempt.agentPath) staged.add(attempt.agentPath);
      if (attempt.conversationId) staged.add(attempt.conversationId);
    }
    const task = lane.taskIds?.[0];
    const id = task ? `task:${task}` : `lane:${lane.id}`;
    const since = stop.sinceMs === null ? null : stop.sinceMs / 1000;
    const known = stops.get(id);
    if (!known || (since ?? 0) > (known.since ?? 0)) stops.set(id, { id, project: lane.project, holder: stop.holder, since, lane });
  }
  const conversation = (file: FileEntry, project: string, holder: StopHolder, since: number) => {
    if (staged.has(file.path) || (file.conversationId && staged.has(file.conversationId))) return;
    const id = `conversation:${file.conversationId ?? file.path}`;
    if (!stops.has(id)) stops.set(id, { id, project, holder, since, file });
  };
  for (const entry of waits) if (entry.kind === "conversation") conversation(entry.item.file, entry.item.project, "nobody", entry.item.since);
  /* What its orchestrator already has leaves the board's queue of waits. */
  for (const file of files) {
    if (file.attentionRoute?.owner !== "seat") continue;
    const reason = attentionReason(file, now);
    if (reason && !reason.dismissal && reason.route?.owner === "seat") conversation(file, projectKey(file), "seat", reason.since);
  }
  return [...stops.values()].sort((a, b) => (b.since ?? 0) - (a.since ?? 0) || a.id.localeCompare(b.id));
}

/** Reads the fleet from the board's one queue of waits, the lanes and the files the browser holds. */
export function readFleet(files: readonly FileEntry[], now: number, waits: readonly MobileAttentionEntry[], lanes: readonly Pipeline[] = EMPTY, closing: readonly string[] = EMPTY): Fleet {
  const byProject = new Map<string, ProjectFleet>();
  const formsByProject = new Map<string, number>();
  const total: ProjectFleet = { ...NOTHING };
  const of = (project: string) => {
    let row = byProject.get(project);
    if (!row) byProject.set(project, row = { ...NOTHING });
    return row;
  };
  const workingByProject = new Map<string, number>();
  const startedByProject = new Map<string, number>();
  for (const file of files) {
    if (!isWorkingAgent(file, now)) continue;
    const project = projectKey(file);
    workingByProject.set(project, of(project).working += 1);
    startedByProject.set(project, Math.max(startedByProject.get(project) ?? 0, (workingSince(file) ?? 0) / 1000));
    total.working += 1;
  }
  for (const entry of waits) {
    if (!needsYouHolds(entry)) continue;
    const project = attentionEntryProject(entry);
    of(project).forms += 1;
    total.forms += 1;
    formsByProject.set(project, (formsByProject.get(project) ?? 0) + 1);
  }
  const stops = readStops(files, now, waits, lanes, new Set(closing));
  for (const { project } of stops) of(project).stopped += 1;
  total.stopped = stops.length;
  return { ...total, stops, byProject, formsByProject, workingByProject, startedByProject };
}

export function fleetOf(fleet: Fleet, project: string): ProjectFleet {
  return fleet.byProject.get(project) ?? NOTHING;
}

/** One tone per project: a question outranks live work, live work outranks a stop. */
export function fleetTone({ forms, working, stopped }: ProjectFleet): StateTone {
  return forms ? "form" : working ? "live" : stopped ? "stopped" : "quiet";
}
