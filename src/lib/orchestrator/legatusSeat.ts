import { ensureSelf, readSelf } from "@/lib/links/self";
import { legatusProjectKey } from "@/lib/projects/serviceProject";
import { orchestratorSeatFor } from "./seats";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import { existingTeamStore } from "@/lib/team/store";
import { workspacePrincipalAccess, workspacePrincipalAllows } from "@/lib/team/workspacePrincipal";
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

/** Installation seats have installation reach; member-bound seats inherit the
 * member's current project reach, and an unavailable authority store grants none. */
export function legatusCanReachProject(project: string): boolean {
  return legatusProjectAccess()(project);
}

export function legatusProjectAccess(): (project: string) => boolean {
  const installation = localLegatusProject();
  const seat = installation ? orchestratorSeatFor(installation).active : null;
  if (!seat?.conversationId) return () => false;
  if (!seat.workspace) return () => true;
  return workspacePrincipalAccess(seat.workspace);
}

/** Candidate project keys for a bounded agenda query; null means installation-wide. */
export function legatusReachableProjects(): readonly string[] | null {
  const installation = localLegatusProject();
  const seat = installation ? orchestratorSeatFor(installation).active : null;
  if (!seat?.conversationId) return [];
  if (!seat.workspace) return null;
  const store = existingTeamStore();
  if (!store) return [];
  const access = workspacePrincipalAccess(seat.workspace, store);
  return [...new Set(workspaceScope(store, seat.workspace.memberId).projectFilter.allowed
    .filter(access).flatMap(projectAliasKeys))];
}
