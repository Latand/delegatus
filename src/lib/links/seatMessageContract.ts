import { isLegatusProject } from "@/lib/projects/serviceProject";

/** The one route a project seat has to Legatus on its own machine. */
export const LEGATUS_ROUTE = 'call send_message_to_orchestrator with project "legatus" and no machine';

export const LINKED_SEAT_RECEIPT_SCOPE = {
  recipient: "remote-project-seat",
  deliveryNote: `A linked send ends at the remote project seat. It never delivers to Legatus. State accepted confirms admission for delivery to that seat. To reach Legatus, ${LEGATUS_ROUTE}.`,
} as const;

export const LINKED_LEGATUS_REFUSAL = {
  code: "linked_legatus_unreachable",
  message: `Linked messages reach the remote project seat only. To message Legatus, ${LEGATUS_ROUTE}.`,
} as const;

/** Legatus holds no seat of a shared project, so it never writes over a link itself. */
export const LEGATUS_REMOTE_SEAT_REFUSAL = {
  code: "orchestrator_relay_refused",
  message: "Legatus messages project seats on this machine only. To reach a seat on another machine, send the message without machine to the local seat of the shared project and ask it to relay it to that machine; the local seat can relay over the link.",
} as const;

export const LINKED_RECIPIENT_REFUSAL = {
  code: "linked_recipient_unsupported",
  message: `Linked messages address a remote project seat by project and machine. To reach Legatus, ${LEGATUS_ROUTE}.`,
} as const;

/** The spoken name of Legatus, in any letter case. */
export function namesLegatus(project: string): boolean {
  return project.trim().toLowerCase() === "legatus";
}

export function isLinkedLegatusTarget(project: string): boolean {
  return namesLegatus(project) || isLegatusProject(project.trim().toLowerCase());
}
