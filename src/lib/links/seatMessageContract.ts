import { isLegatusProject } from "@/lib/projects/serviceProject";

export const LINKED_SEAT_RECEIPT_SCOPE = {
  recipient: "remote-project-seat",
  deliveryNote: "A linked send ends at the remote project seat. It never delivers to Legatus. State accepted confirms admission for delivery to that seat. To reach Legatus, use the local Legatus channel.",
} as const;

export const LINKED_LEGATUS_REFUSAL = {
  code: "linked_legatus_unreachable",
  message: "Linked messages reach the remote project seat only. To message Legatus, use the local Legatus channel without machine.",
} as const;

/** Legatus holds no seat of a shared project, so it never writes over a link itself. */
export const LEGATUS_REMOTE_SEAT_REFUSAL = {
  code: "orchestrator_relay_refused",
  message: "Legatus messages project seats on this machine only. To reach a seat on another machine, send the message without machine to the local seat of the shared project and ask it to relay it to that machine; the local seat can relay over the link.",
} as const;

export const LINKED_RECIPIENT_REFUSAL = {
  code: "linked_recipient_unsupported",
  message: "Linked messages address a remote project seat by project and machine. Use the local Legatus channel to reach Legatus.",
} as const;

export function isLinkedLegatusTarget(project: string): boolean {
  const name = project.trim().toLowerCase();
  return name === "legatus" || isLegatusProject(name);
}
