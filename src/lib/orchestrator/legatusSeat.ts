import { ensureSelf, readSelf } from "@/lib/links/self";
import { legatusProjectKey } from "@/lib/projects/serviceProject";
import { orchestratorSeatFor } from "./seats";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import { existingTeamStore } from "@/lib/team/store";
import { workspacePrincipalAccess } from "@/lib/team/workspacePrincipal";
import { projectAliasKeys } from "@/lib/projects/aliases";

export function localLegatusProject(): string | null {
  const self = readSelf();
  return self?.installId ? legatusProjectKey(self.installId) : null;
}

/** The explicit designation flow uses this when the install has never linked. */
export function ensureLegatusProject(): string {
  const self = ensureSelf();
  if (!self?.installId) throw new Error("local installation identity is unavailable");
  return legatusProjectKey(self.installId);
}

export function currentLegatusSeat(conversationId: string | null) {
  if (!conversationId) return null;
  const project = localLegatusProject();
  const seat = project ? orchestratorSeatFor(project).active : null;
  return seat?.conversationId === conversationId ? seat : null;
}

/** A member-bound seat inherits its member's live project reach. */
export function legatusSeatProjectAccess(seat: NonNullable<ReturnType<typeof currentLegatusSeat>>): (project: string) => boolean {
  return seat.workspace ? workspacePrincipalAccess(seat.workspace) : () => true;
}

/** Resolve both the designation and its current grant at the point of use. */
export function legatusSeatForProject(conversationId: string | null, project: string) {
  const seat = currentLegatusSeat(conversationId);
  return seat && legatusSeatProjectAccess(seat)(project) ? seat : null;
}

/** Candidate project keys for a bounded agenda query; null means installation-wide. */
export function legatusReachableProjects(seat: NonNullable<ReturnType<typeof currentLegatusSeat>>): readonly string[] | null {
  if (!seat.workspace) return null;
  const store = existingTeamStore();
  if (!store) return [];
  const member = store.member(seat.workspace.memberId);
  if (member?.status !== "active") return [];
  if (member.role === "owner") return null;
  const access = workspacePrincipalAccess(seat.workspace, store);
  return [...new Set(workspaceScope(store, seat.workspace.memberId).projectFilter.allowed
    .filter(access).flatMap(projectAliasKeys))];
}
