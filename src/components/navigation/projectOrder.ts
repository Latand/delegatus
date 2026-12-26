import type { ProjectSummary } from "../projectModel";
import { fleetOf, type Fleet } from "./fleet";

/**
 * Latest work first. Where an agent works the work is going on now, so those
 * projects lead, the newest turn on top: the age their newest card on the
 * Overview shows. The rest follow by their last activity. A turn's start stands
 * still while it runs, so rows do not trade places on every poll.
 */
const byLatestWork = (fleet: Fleet) => (a: ProjectSummary, b: ProjectSummary) => {
  const [one, two] = [fleet.startedByProject.get(a.project), fleet.startedByProject.get(b.project)];
  const later = one === undefined && two === undefined ? b.smt - a.smt : (two ?? -1) - (one ?? -1);
  return later || a.project.localeCompare(b.project);
};

export interface SidebarOrder<T> {
  /** What always stands first: the projects with a question to the operator, then the pinned ones. */
  first: T[];
  /** Every other project, the one that worked last on top. */
  rest: T[];
}

/**
 * The sidebar's order of projects: those with an open question to the
 * operator, then the pinned ones, then the rest by their latest work. A pinned
 * project with a question stands among the questions and keeps its crown.
 */
export function sidebarOrder<T extends ProjectSummary>(rows: readonly T[], crowned: ReadonlySet<string>, fleet: Fleet): SidebarOrder<T> {
  const sorted = [...rows].sort(byLatestWork(fleet));
  const asks = (row: T) => fleetOf(fleet, row.project).forms > 0;
  return {
    first: [...sorted.filter(asks), ...sorted.filter((row) => !asks(row) && crowned.has(row.project))],
    rest: sorted.filter((row) => !asks(row) && !crowned.has(row.project)),
  };
}
