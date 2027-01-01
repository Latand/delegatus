import type { Member, TeamActor } from "./contract";
import { TeamError } from "./members";
import { existingTeamStore, type TeamStore } from "./store";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { pinnedProjectAliases, projectAliasResolver } from "@/lib/projects/aliases";
import { fingerprint } from "@/lib/fingerprint";
import { knownProjectKey, knownWorkspaceProjects, placedWorkspaceOf, workspaceDirectory } from "./workspaces";

export type WorkspaceAccess = "owner" | "manager" | "member" | "none";

/** One request owns this snapshot; membership is never cached across requests. */
export function workspaceScope(store: TeamStore, memberId: string) {
  const member = store.member(memberId);
  const resolve = projectAliasResolver();
  const directory = workspaceDirectory(store, { resolve });
  const known = knownWorkspaceProjects({ resolve });
  const roles = new Map(store.workspaceMemberships(memberId).filter(row => directory.workspaces.some(workspace => workspace.id === row.workspaceId)).map(row => [row.workspaceId, row.role]));
  const active = member?.status === "active";
  const owner = active && member.role === "owner";
  const manager = active && [...roles.values()].includes("manager");
  const assigned = new Set(directory.workspaces.flatMap(workspace => workspace.projects));
  const allowed = new Set(directory.workspaces.filter(workspace => roles.has(workspace.id)).flatMap(workspace => workspace.projects));
  if (manager) for (const project of known) if (!assigned.has(project)) allowed.add(project);
  return {
    memberId,
    owner,
    manager,
    projectFilter: {
      allowed: [...allowed].sort(),
    },
    workspaces: directory.workspaces.filter(workspace => owner || (active && roles.has(workspace.id))),
    role(workspaceId: string): WorkspaceAccess {
      if (!active || !directory.workspaces.some(workspace => workspace.id === workspaceId)) return "none";
      return owner ? "owner" : roles.get(workspaceId) ?? "none";
    },
    canAct(project: string | null | undefined): boolean {
      if (!active) return false;
      if (owner) return true;
      const workspaceId = project ? directory.workspaceOf(project) : null;
      return Boolean(workspaceId && roles.has(workspaceId));
    },
    canReadFile(project: string | null | undefined): boolean {
      return Boolean(active && (owner || (project && known.has(resolve(project)) && allowed.has(resolve(project)))));
    },
    access(project: string | null | undefined): WorkspaceAccess {
      if (!active) return "none";
      if (owner) return "owner";
      if (!project || project === "project_unresolved") return "none";
      const workspaceId = directory.workspaceOf(project);
      return workspaceId ? roles.get(workspaceId) ?? "none" : manager && known.has(resolve(project)) ? "manager" : "none";
    },
  };
}

/** An agent bound to every workspace its member belongs to. */
export const ANY_MEMBER_WORKSPACE = "*";

/** What one project's decision rested on, and the answer. */
export interface WorkspaceProjectAccess {
  access: WorkspaceAccess;
  /** Everything this decision read, for a later read to compare with. It names
      no installation-wide counter, so an unrelated change leaves it equal. */
  evidence: string;
}

/** Whether the member belongs to a workspace that still exists: the question
    middleware asks before a route decides about one project. */
export function hasWorkspaceMembership(store: TeamStore, memberId: string): boolean {
  return store.workspaceMemberships(memberId).some(row => store.workspaceExists(row.workspaceId));
}

/**
 * `workspaceScope(store, memberId).access(project)` for one project, from its
 * own placement rows and this member's own memberships. The cost does not grow
 * with other projects, placements or members.
 *
 * `owned` says the requested conversation's registry record names this very
 * project. On a cold catalog that record is what makes the project known.
 * `within` narrows the answer to one workspace, for an agent bound to it, or to
 * placed projects alone (`ANY_MEMBER_WORKSPACE`). Null is an agent bound to no
 * workspace, which reaches nothing.
 */
export function workspaceProjectAccess(store: TeamStore, memberId: string, project: string | null | undefined,
  options: { owned?: boolean; within?: string | null } = {}): WorkspaceProjectAccess {
  const member = store.member(memberId);
  const active = member?.status === "active";
  const answer = (access: WorkspaceAccess, ...evidence: unknown[]): WorkspaceProjectAccess =>
    ({ access, evidence: JSON.stringify([access, memberId, member?.status, member?.role, options.within, ...evidence]) });
  if (!active) return answer("none");
  if (member.role === "owner" && options.within === undefined) return answer("owner");
  if (!project || project === "project_unresolved" || options.within === null) return answer("none");
  const aliases = pinnedProjectAliases();
  const placed = placedWorkspaceOf(store, project, aliases);
  const memberships = store.workspaceMemberships(memberId).filter(row => store.workspaceExists(row.workspaceId));
  const read = [placed.rows, memberships];
  if (placed.workspaceId) {
    const role = memberships.find(row => row.workspaceId === placed.workspaceId)?.role;
    const reached = role && (options.within === undefined || options.within === ANY_MEMBER_WORKSPACE || options.within === placed.workspaceId);
    return answer(reached ? role : "none", ...read);
  }
  // A bound agent acts inside placed projects only.
  if (options.within !== undefined || !memberships.some(row => row.role === "manager")) return answer("none", ...read);
  const known = knownProjectKey(project, aliases) ?? (options.owned ? "registry" : null);
  return answer(known ? "manager" : "none", ...read, known);
}

/** The workspaces this scope owns or manages, as the browser's view names them. */
export function managedWorkspaceIds(scope: Pick<ReturnType<typeof workspaceScope>, "workspaces" | "role">): string[] {
  return scope.workspaces.filter(workspace => ["owner", "manager"].includes(scope.role(workspace.id))).map(workspace => workspace.id);
}

/** A mark of every project this scope reads, for the authority a saved
    catalog is kept under. The workspace lists alone miss a manager's known
    unassigned projects: one placed into a workspace they are not in leaves
    their lists as they were and takes the project away. */
export function projectReach(scope: Pick<ReturnType<typeof workspaceScope>, "owner" | "projectFilter">): string {
  return scope.owner ? "all" : fingerprint(JSON.stringify(scope.projectFilter.allowed));
}

export function workspaceAccess(actor: TeamActor, project: string | null | undefined): WorkspaceAccess {
  if (actor.kind === "operator") return "owner";
  if (actor.kind !== "member") return "none";
  const store = existingTeamStore();
  return store ? workspaceScope(store, actor.memberId).access(project) : "none";
}

export function requireWorkspaceManager(store: TeamStore, actor: Member, workspaceId: unknown): string {
  if (typeof workspaceId !== "string") throw new TeamError("workspace_required", "choose a workspace", 400);
  const role = workspaceScope(store, actor.id).role(workspaceId);
  if (role !== "owner" && role !== "manager") throw new TeamError("workspace_forbidden", "workspace access denied", 403);
  return workspaceId;
}

/** Invites are checked again at redemption: a removed manager cannot enroll people. */
export function inviteWorkspace(store: TeamStore, actor: Member, workspaceId: unknown): string | null {
  if (workspaceId !== undefined && workspaceId !== null) return requireWorkspaceManager(store, actor, workspaceId);
  if (store.member(actor.id)?.status !== "active" || store.member(actor.id)?.role !== "owner") throw new TeamError("owner_required", "only the owner can invite without a workspace", 403);
  return null;
}

export interface WorkspaceProjectFilter {
  allowed: readonly string[];
}

export function projectInWorkspaceFilter(filter: WorkspaceProjectFilter, project: string | null): boolean {
  return Boolean(project && project !== "project_unresolved" && filter.allowed.includes(project));
}

/** Raw Legatus records can quote forms from several projects. Indexed fragments
 * and historical byte ranges carry no per-form authorization metadata. */
export function memberTranscriptProject(project: string | null | undefined): boolean {
  return !!project && !isLegatusProject(project);
}
