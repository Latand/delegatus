import { ensureSelf, readSelf } from "@/lib/links/self";
import { legatusProjectKey } from "@/lib/projects/serviceProject";
import { orchestratorSeatFor } from "./seats";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import { existingTeamStore } from "@/lib/team/store";
import { agentRegistry } from "@/lib/agent/registry";
import { conversationWorkspacePrincipal, MEMBER_WORKSPACE_SET, workspacePrincipalAccess } from "@/lib/team/workspacePrincipal";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { readOperatorSettings } from "@/lib/operator/settings";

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

/** An adopted conversation may retain a launch restriction of its own. */
export function legatusConversationPrincipal(seat: NonNullable<ReturnType<typeof currentLegatusSeat>>, store = existingTeamStore()) {
  return conversationWorkspacePrincipal(id => id.startsWith("conversation_")
    ? agentRegistry().conversation(id as `conversation_${string}`) : agentRegistry().conversationForPath(id), seat.conversationId, store);
}

/** Candidate project keys for a bounded agenda query; null means installation-wide. */
export function legatusReachableProjects(seat: NonNullable<ReturnType<typeof currentLegatusSeat>>): readonly string[] | null {
  const store = existingTeamStore();
  const principal = legatusConversationPrincipal(seat, store);
  let reachable: Set<string> | null = null;
  for (const binding of [principal, seat.workspace]) {
    if (!binding) continue;
    if (!store) return [];
    const scope = workspaceScope(store, binding.memberId);
    if (binding.workspaceId === MEMBER_WORKSPACE_SET && scope.owner) continue;
    const projects = binding.workspaceId === MEMBER_WORKSPACE_SET ? scope.projectFilter.allowed
      : scope.workspaces.find(workspace => workspace.id === binding.workspaceId)?.projects ?? [];
    const allowed: string[] = projects.filter(project => scope.canAct(project) && (!reachable || reachable.has(project)));
    reachable = new Set(allowed);
  }
  return reachable ? [...new Set([...reachable].flatMap(projectAliasKeys))] : null;
}

/** A member-bound designation keeps its private task list while it has live workspace reach. */
export function legatusOwnsTasks(seat: ReturnType<typeof currentLegatusSeat>, project: string): boolean {
  return !!seat && seat.project === project && legatusReachableProjects(seat)?.length !== 0;
}

/** Pin the switch revision alongside the designation before a task call can yield. */
export function captureLegatusTaskAuthority(
  seat: NonNullable<ReturnType<typeof currentLegatusSeat>>,
  currentSeat: () => ReturnType<typeof currentLegatusSeat>,
  refuse: () => never,
): () => void {
  const conversationId = seat.conversationId;
  if (!conversationId) return refuse();
  const revision = readOperatorSettings().legatus?.changedAt;
  const workspace = JSON.stringify(seat.workspace);
  const generation = () => {
    const registry = agentRegistry();
    const record = conversationId.startsWith("conversation_")
      ? registry.conversation(conversationId as `conversation_${string}`)
      : registry.conversationForPath(conversationId);
    const latest = record?.generations.at(-1);
    if (record?.supersededBy || latest?.archivedAt) refuse();
    return latest?.id ?? null;
  };
  const pinnedGeneration = generation();
  const assert = () => {
    const current = currentSeat();
    const setting = readOperatorSettings().legatus;
    if (!setting?.enabled || setting.changedAt !== revision
      || current?.state !== "active" || current.seatEpoch !== seat.seatEpoch
      || current.conversationId !== conversationId || current.project !== seat.project
      || JSON.stringify(current.workspace) !== workspace
      || generation() !== pinnedGeneration || !legatusOwnsTasks(current, seat.project)) refuse();
  };
  assert();
  return assert;
}
