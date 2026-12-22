import type { ProjectSummary } from "../projectModel";
import { fleetOf, type Fleet } from "./fleet";

/** Two projects active within the same five minutes keep their places, so live rows do not trade them on every poll. */
const bucket = (seconds: number) => Math.floor(seconds / 300);

const byLatestWork = (a: ProjectSummary, b: ProjectSummary) => bucket(b.smt) - bucket(a.smt) || a.project.localeCompare(b.project);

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
  const sorted = [...rows].sort(byLatestWork);
  const asks = (row: T) => fleetOf(fleet, row.project).forms > 0;
  return {
    first: [...sorted.filter(asks), ...sorted.filter((row) => !asks(row) && crowned.has(row.project))],
    rest: sorted.filter((row) => !asks(row) && !crowned.has(row.project)),
  };
}
