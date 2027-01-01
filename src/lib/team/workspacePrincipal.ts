import type { RegistryFile, RegistryConversation } from "@/lib/agent/registry";
import type { LaunchProfile } from "@/lib/accounts/migration/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { canonicalProject } from "@/lib/projects/aliases";
import { existingTeamStore, type TeamStore } from "./store";
import { placedWorkspaceOf, workspaceDirectory } from "./workspaces";
import { workspaceScope } from "./workspaceAccess";
import { orchestratorWorkspaceBindingOrUnknown, orchestratorWorkspacePrincipalsOrUnknown } from "@/lib/orchestrator/seats";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { TeamError } from "./members";
import { isLegatusProject } from "@/lib/projects/serviceProject";

/** Durable marker for a Legatus seat bound to all projects its member can reach. */
export const MEMBER_WORKSPACE_SET = "__member_workspace_set__";

export type WorkspacePrincipal = NonNullable<LaunchProfile["workspace"]>;

/** Where a conversation's reach comes from. `fromMessage` is true when the
 * latest person to write decided it (theirs, or inherited through a rotation)
 * and false when a launch or a designation bound it. */
export interface WorkspaceReach {
  principal: WorkspacePrincipal | null;
  fromMessage: boolean;
}

/** Parent links are durable, including pipeline source and migration generations.
 * A missing principal means an installation-owned launch. A bound principal
 * survives revocation and project moves; those can only remove its authority. */
export function conversationWorkspacePrincipal(snapshot: RegistryFile | ((id: string) => RegistryConversation | null), id: string | null, store = existingTeamStore(), aliasesOf?: (id: string) => readonly string[]): WorkspacePrincipal | null {
  return conversationWorkspaceReach(snapshot, id, store, false, aliasesOf).principal;
}

/**
 * A project's seat states its own reach, so resolution ends at it:
 * - a seat designated for a member keeps that binding whoever writes later;
 * - a seat that inherited a member's reach through a rotation keeps that
 *   binding until an authorized designation changes it;
 * - an installation seat keeps its installation authority across human input.
 * Its parent link is the handover to the seat it replaced and carries no
 * authority: whoever designated the successor already decided that.
 *
 * `throughInstallationSeats` is the Telegram connector's question
 * (telegramAuthority.ts): an ancestor that is a current installation seat then
 * answers with its own authority too, not with its latest author.
 *
 * `aliasesOf` answers every id that resolves to a conversation. With it each
 * seat is read by the identity asked about, so the walk costs its own length
 * and never the whole seat record.
 */
export function conversationWorkspaceReach(snapshot: RegistryFile | ((id: string) => RegistryConversation | null), id: string | null, store = existingTeamStore(), throughInstallationSeats = false, aliasesOf?: (id: string) => readonly string[]): WorkspaceReach {
  const callerId = id;
  const lookup = (key: string) => typeof snapshot === "function" ? snapshot(key)
    : Object.hasOwn(snapshot.conversations, key) ? snapshot.conversations[key] : null;
  const seen = new Set<string>();
  // One lazy, identity-cached seat map per resolution. Solo installations skip it;
  // persisted launch bindings still fail closed if their team store vanishes.
  let seats: ReturnType<typeof orchestratorWorkspacePrincipalsOrUnknown> | undefined;
  const hasWorkspaces = Boolean(store?.hasWorkspaces());
  // A launch binding is the narrower answer, so it stands when seats cannot be
  // read; an unbound conversation has no such fallback and refuses.
  const seatBinding = (id: string, bound: boolean) => {
    if (!hasWorkspaces) return undefined;
    if (aliasesOf) {
      const binding = orchestratorWorkspaceBindingOrUnknown(id, aliasesOf(id));
      if (binding === null && !bound) throw new Error("workspace seat authority is unavailable");
      return binding ?? undefined;
    }
    if (!seats) {
      const principals = orchestratorWorkspacePrincipalsOrUnknown();
      if (!principals) {
        if (bound) return undefined;
        throw new Error("workspace seat authority is unavailable");
      }
      seats = principals;
    }
    return seats.get(id);
  };
  // The answer never carries the launch marker, so whatever a conversation
  // launches or designates from it is bound in the ordinary way.
  const bound = (principal: WorkspacePrincipal, fromMessage: boolean): WorkspaceReach => {
    const member = store?.member(principal.memberId);
    return { principal: member?.status === "active" && member.role === "owner" ? null
      : { memberId: principal.memberId, workspaceId: principal.workspaceId }, fromMessage };
  };
  while (id && !seen.has(id)) {
    seen.add(id);
    const conversation = lookup(id);
    const profile = conversation?.generations.at(-1)?.launchProfile;
    const seat = seatBinding(id, Boolean(profile?.workspace));
    // A designation owns the seat's authority. Human messages carry requests;
    // they do not redesignate the seat. Preserve an explicit launch restriction
    // as well, including when an installation seat adopts a member's worker.
    if ((id === callerId || throughInstallationSeats) && seat && authorizedManagerSeats({
      ...seat.authority,
      resolveAlias: key => lookup(key)?.id ?? key,
      conversationFacts: key => {
        const row = lookup(key);
        const project = row?.projectOwnership?.project;
        return row ? { superseded: Boolean(row.supersededBy), hasGeneration: row.generations.length > 0,
          project: project ? canonicalProject(project) : null } : null;
      },
    }, id).length > 0) {
      const launched = profile?.workspace && !profile.workspace.fromMessage ? profile.workspace : undefined;
      const principal = launched ?? seat.workspace;
      if (!principal) return { principal: null, fromMessage: false };
      if (id === callerId) return bound(principal, !launched && seat.fromMessage);
    }
    // Ancestors and rejected designations retain the ordinary precedence:
    // fixed bindings, then the latest author, then inherited message authority.
    const designated = seat?.fromMessage ? undefined : seat?.workspace;
    const marked = profile?.workspace?.fromMessage ? profile.workspace : undefined;
    const inherited = designated ? undefined : seat?.fromMessage ? seat.workspace : marked;
    const principal = inherited ? undefined : designated && marked ? designated : profile?.workspace ?? seat?.workspace;
    if (principal) return bound(principal, false);
    const memberId = store?.latestConversationMember(id);
    if (memberId) {
      const member = store!.member(memberId);
      if (member?.role === "owner" && member.status === "active") return { principal: null, fromMessage: true };
      const project = conversationProjectKey(conversation?.projectOwnership, profile);
      return { principal: { memberId, workspaceId: project ? placedWorkspaceOf(store!, project).workspaceId : null }, fromMessage: true };
    }
    if (inherited) return bound(inherited, true);
    if (seat) return { principal: null, fromMessage: false };
    id = profile?.parentConversationId ?? null;
  }
  return { principal: null, fromMessage: false };
}

export function memberWorkspacePrincipal(store: TeamStore, memberId: string, project: string | null): WorkspacePrincipal | null {
  const member = store.member(memberId);
  if (member?.role === "owner" && member.status === "active") return null;
  if (isLegatusProject(project ?? "")) return { memberId, workspaceId: MEMBER_WORKSPACE_SET };
  return { memberId, workspaceId: project ? workspaceDirectory(store).workspaceOf(project) : null };
}

/** Server-admitted human input must never fall back to installation reach
 * when its author or current project permission cannot be established. */
export function requireMemberWorkspacePrincipal(memberId: string, project: string | null): WorkspacePrincipal | null {
  const store = existingTeamStore();
  if (!store || store.member(memberId)?.status !== "active")
    throw new TeamError("team_store_unavailable", "member authority is unavailable", 503);
  const principal = memberWorkspacePrincipal(store, memberId, project);
  if (principal && !workspacePrincipalAllows(principal, project, store))
    throw new TeamError("workspace_forbidden", "workspace access denied", 403);
  return principal;
}

export function workspacePrincipalAllows(principal: WorkspacePrincipal, project: string | null | undefined, store = existingTeamStore()): boolean {
  return workspacePrincipalAccess(principal, store)(project);
}

/** A single synchronous guard shares one live membership snapshot. */
export function workspacePrincipalAccess(principal: WorkspacePrincipal, store = existingTeamStore()): (project: string | null | undefined) => boolean {
  if (!store) return () => false;
  const scope = workspaceScope(store, principal.memberId);
  if (principal.workspaceId === MEMBER_WORKSPACE_SET) return project => scope.canAct(project);
  if (!principal.workspaceId) return () => false;
  const projects = new Set(scope.workspaces.find(workspace => workspace.id === principal.workspaceId)?.projects ?? []);
  return project => Boolean(project && scope.canAct(project) && projects.has(canonicalProject(project)));
}
