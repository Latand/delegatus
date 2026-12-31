import { activeOrchestratorSeats, type OrchestratorSeat } from "@/lib/orchestrator/seats";
import { namedProjectDirectory, type NamedProjectSources } from "@/lib/projects/nameResolution";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { lastScannedFiles, lastScannedProjectCatalog } from "@/lib/scanner/scanCache";

/** One project an owner's request can go to: its designated seat and what tells it apart. */
export type OwnerSeatProject = {
  /** The key send_message_to_orchestrator accepts as `project`. */
  project: string;
  name: string;
  /** The project folder's name, when the catalog recorded one. */
  folder: string | null;
  /** The seat's conversation: conversation_messages reads its recent messages. */
  /** Null while the seat has no conversation to read yet. */
  seat_conversation_id: string | null;
};

const MAX_PROJECTS = 60;

const productionSources: NamedProjectSources = {
  lastCompletedCatalog: () => {
    const projectCatalog = lastScannedProjectCatalog();
    const files = lastScannedFiles();
    return projectCatalog && files ? { projectCatalog, files } : null;
  },
};

/**
 * Every project with a designated seat, for the owner-turn agent to choose
 * from. The list is data: the agent decides which seat a request belongs to
 * after reading the seats' recent messages and tasks; nothing here picks one.
 */
export function ownerSeatProjects(sources: { seats?: () => readonly OrchestratorSeat[]; directory?: NamedProjectSources } = {}): OwnerSeatProject[] {
  try {
    const seats = (sources.seats ?? activeOrchestratorSeats)().filter(seat => !isLegatusProject(seat.project));
    const directory = namedProjectDirectory(sources.directory ?? productionSources, seats.map(seat => seat.project));
    const rows = new Map<string, OwnerSeatProject>();
    for (const seat of seats) {
      const project = directory.canonical(seat.project);
      if (rows.has(project) || isLegatusProject(project)) continue;
      rows.set(project, { project, name: directory.nameOf(project) ?? "Unnamed project", folder: directory.detail(project).folder,
        seat_conversation_id: seat.conversationId });
    }
    return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.project.localeCompare(b.project)).slice(0, MAX_PROJECTS);
  } catch {
    // An unreadable seat store leaves the list empty; the tools still answer.
    return [];
  }
}
