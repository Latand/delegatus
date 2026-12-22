import type { FileEntry } from "@/lib/types";

import { attentionEntryProject, needsYouHolds, type MobileAttentionEntry } from "../attention/attentionQueue";
import { workingAgentCounts } from "../workingAgents";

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
  /** Lanes and conversations that stopped and wait for their orchestrator. */
  stopped: number;
}

export interface Fleet extends ProjectFleet {
  byProject: ReadonlyMap<string, ProjectFleet>;
  /** Forms by project, the shape the phone's sheet and the panels read. */
  formsByProject: ReadonlyMap<string, number>;
  /** Working agents by project, the shape `buildProjectSummaries` reads. */
  workingByProject: ReadonlyMap<string, number>;
}

/** What a project's dot says: a question waits, an agent works, the work stopped, or nothing happens. */
export type StateTone = "form" | "live" | "stopped" | "quiet";

const NOTHING: ProjectFleet = { forms: 0, working: 0, stopped: 0 };

/** Reads the fleet from the board's one queue of waits and the files the browser holds. */
export function readFleet(files: readonly FileEntry[], now: number, waits: readonly MobileAttentionEntry[]): Fleet {
  const byProject = new Map<string, ProjectFleet>();
  const formsByProject = new Map<string, number>();
  const total: ProjectFleet = { ...NOTHING };
  const of = (project: string) => {
    let row = byProject.get(project);
    if (!row) byProject.set(project, row = { ...NOTHING });
    return row;
  };
  const workingByProject = workingAgentCounts(files, now);
  for (const [project, count] of workingByProject) {
    of(project).working = count;
    total.working += count;
  }
  for (const entry of waits) {
    const project = attentionEntryProject(entry);
    if (needsYouHolds(entry)) {
      of(project).forms += 1;
      total.forms += 1;
      formsByProject.set(project, (formsByProject.get(project) ?? 0) + 1);
    } else if (entry.kind === "conversation" || entry.kind === "pipeline") {
      of(project).stopped += 1;
      total.stopped += 1;
    }
  }
  return { ...total, byProject, formsByProject, workingByProject };
}

export function fleetOf(fleet: Fleet, project: string): ProjectFleet {
  return fleet.byProject.get(project) ?? NOTHING;
}

/** One tone per project: a question outranks live work, live work outranks a stop. */
export function fleetTone({ forms, working, stopped }: ProjectFleet): StateTone {
  return forms ? "form" : working ? "live" : stopped ? "stopped" : "quiet";
}
